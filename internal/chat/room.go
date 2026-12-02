// Package chat keeps temporary end-to-end encrypted chat rooms in memory.
// The server never sees plaintext: names and messages arrive already encrypted,
// and only hashes of the join token, admin key and session tokens are kept.
// Rooms live in one process, so this only works on a single instance; scaling out would need Redis pub/sub.
package chat

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"sync"
	"time"
)

// MaxMembers is the hard cap per room, admin included.
const MaxMembers = 5

const outBuffer = 64

// Wrong guesses allowed per minute. Join tokens are counted per IP, so one
// guesser (a kicked member, say) only locks themselves out, and per room, so
// guesses spread over many IPs still stop. Admin keys are counted per room.
const (
	adminTries       = 5
	joinTriesPerIP   = 10
	joinTriesPerRoom = 100
	tryWindow        = time.Minute
	maxTrackedIPs    = 256 // per room; expired entries are pruned past this
)

// RoomsPerOwner caps the rooms one IP can have open at once.
const RoomsPerOwner = 5

type tries struct {
	fails int
	reset time.Time
}

func (t *tries) blocked(now time.Time, max int) bool {
	if now.After(t.reset) {
		t.fails, t.reset = 0, now.Add(tryWindow)
	}
	return t.fails >= max
}

var (
	ErrNotFound     = errors.New("room not found") // also returned for a wrong join token
	ErrBadAdminKey  = errors.New("wrong admin key")
	ErrRoomFull     = errors.New("room is full")
	ErrNameTaken    = errors.New("name is taken")
	ErrTooManyRooms = errors.New("too many rooms")
	ErrOwnerLimit   = errors.New("too many rooms from this address")
	ErrRateLimited  = errors.New("too many attempts")
	ErrNameRequired = errors.New("name required") // a new seat needs a name; a held seat doesn't
	ErrNotAdmin     = errors.New("admin only")
	ErrBadTarget    = errors.New("can't kick that seat")
)

type Reason string

const (
	ReasonIdle     Reason = "idle"
	ReasonLifetime Reason = "lifetime"
	ReasonDeleted  Reason = "deleted"
)

type Config struct {
	IdleTimeout time.Duration // no messages for this long destroys the room
	SeatHold    time.Duration // how long a dropped member keeps their seat
	MaxRooms    int
	Clock       Clock // nil means the real clock; tests pass a fake one
}

// Clock is the hub's source of time, so tests can move time instead of sleeping.
type Clock interface {
	Now() time.Time
	AfterFunc(d time.Duration, f func()) Timer
}

// Timer is satisfied by *time.Timer.
type Timer interface {
	Stop() bool
	Reset(d time.Duration) bool
}

type realClock struct{}

func (realClock) Now() time.Time                            { return time.Now() }
func (realClock) AfterFunc(d time.Duration, f func()) Timer { return time.AfterFunc(d, f) }

// Event is pushed to a connected seat. Data is an opaque ciphertext.
type Event struct {
	Type    string `json:"type"` // joined, left, msg, cleared, password_changed, kicked, removed, destroyed, dropped (server-side only)
	Seat    string `json:"seat,omitempty"`
	EncName string `json:"encName,omitempty"`
	Data    string `json:"data,omitempty"`
	Reason  Reason `json:"reason,omitempty"`
}

type Member struct {
	Seat    string `json:"seat"`
	EncName string `json:"encName"`
	IsAdmin bool   `json:"isAdmin"`
}

type JoinRequest struct {
	RoomID       string
	JoinToken    string
	EncName      string
	NameHMAC     string
	SessionToken string // reclaims a held seat after a reload or drop
	AdminKey     string // claims the admin seat
}

type Session struct {
	SeatID       string
	SessionToken string
	IsAdmin      bool
	WrappedKey   string
	Members      []Member
	IdleTimeout  time.Duration // a message resets the idle clock to this
	IdleLeft     time.Duration
	LifetimeLeft time.Duration
	Out          <-chan Event // closed when this connection is replaced, removed or the room dies
}

type seat struct {
	id          string
	encName     string
	nameHMAC    string
	isAdmin     bool
	sessionHash [32]byte
	out         chan Event // nil while disconnected
	hold        Timer
	holdGen     int
}

type room struct {
	id         string
	salt       string
	wrappedKey string
	joinHash   [32]byte
	adminHash  [32]byte
	seats      map[string]*seat
	idleAt     time.Time
	endAt      time.Time // lifetime deadline, never moves
	owner      string    // keyed hash of the creator's IP, for RoomsPerOwner; never the IP itself
	adminTries tries
	joinTries  tries             // all IPs together
	ipTries    map[string]*tries // keyed by owner hash of the IP
	idle       Timer
	lifetime   Timer
}

type Hub struct {
	cfg      Config
	mu       sync.Mutex // one lock for everything: rooms are tiny and ops are short
	rooms    map[string]*room
	owners   map[string]int // open rooms per owner hash
	ownerKey []byte         // random per process, so owner hashes can't be matched to IPs elsewhere
}

func NewHub(cfg Config) *Hub {
	if cfg.Clock == nil {
		cfg.Clock = realClock{}
	}
	return &Hub{cfg: cfg, rooms: make(map[string]*room), owners: make(map[string]int), ownerKey: []byte(rand.Text())}
}

func (h *Hub) ownerHash(ip string) string {
	if ip == "" {
		return ""
	}
	m := hmac.New(sha256.New, h.ownerKey)
	m.Write([]byte(ip))
	return hex.EncodeToString(m.Sum(nil))
}

func hash(s string) [32]byte { return sha256.Sum256([]byte(s)) }

func hashEq(a, b [32]byte) bool { return subtle.ConstantTimeCompare(a[:], b[:]) == 1 }

// Create stores a new room. The caller validates the lifetime. creatorIP may be
// empty (no per-owner cap); only a keyed hash of it is kept.
func (h *Hub) Create(salt, wrappedKey, joinToken, adminKey string, lifetime time.Duration, creatorIP string) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.rooms) >= h.cfg.MaxRooms {
		return "", ErrTooManyRooms
	}
	owner := h.ownerHash(creatorIP)
	if owner != "" && h.owners[owner] >= RoomsPerOwner {
		return "", ErrOwnerLimit
	}
	r := &room{
		id:         rand.Text(),
		salt:       salt,
		wrappedKey: wrappedKey,
		joinHash:   hash(joinToken),
		adminHash:  hash(adminKey),
		seats:      make(map[string]*seat),
		idleAt:     h.cfg.Clock.Now().Add(h.cfg.IdleTimeout),
		endAt:      h.cfg.Clock.Now().Add(lifetime),
		owner:      owner,
	}
	if owner != "" {
		h.owners[owner]++
	}
	r.idle = h.cfg.Clock.AfterFunc(h.cfg.IdleTimeout, func() { h.expire(r, ReasonIdle) })
	r.lifetime = h.cfg.Clock.AfterFunc(lifetime, func() { h.expire(r, ReasonLifetime) })
	h.rooms[r.id] = r
	return r.id, nil
}

func (h *Hub) Exists(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.rooms[id] != nil
}

// Salt is handed out by room ID alone so the client can derive the join token.
func (h *Hub) Salt(roomID string) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r := h.rooms[roomID]; r != nil {
		return r.salt, nil
	}
	return "", ErrNotFound
}

// Unlock returns wrap(K) only to someone who proves the password via the join token.
func (h *Hub) Unlock(roomID, joinToken, ip string) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomID]
	if r == nil {
		return "", ErrNotFound
	}
	now := h.cfg.Clock.Now()
	perIP := r.ipTry(now, h.ownerHash(ip))
	if r.joinTries.blocked(now, joinTriesPerRoom) || perIP.blocked(now, joinTriesPerIP) {
		return "", ErrRateLimited
	}
	if !hashEq(r.joinHash, hash(joinToken)) {
		r.joinTries.fails++
		perIP.fails++
		return "", ErrNotFound
	}
	return r.wrappedKey, nil
}

func (h *Hub) Join(req JoinRequest) (*Session, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[req.RoomID]
	if r == nil || !hashEq(r.joinHash, hash(req.JoinToken)) {
		return nil, ErrNotFound
	}

	// Reload or drop: the session token gets the same seat and role back.
	if req.SessionToken != "" {
		sh := hash(req.SessionToken)
		for _, s := range r.seats {
			if hashEq(s.sessionHash, sh) {
				h.refreshName(r, s, req.EncName, req.NameHMAC)
				return h.connect(r, s, req.SessionToken), nil
			}
		}
	}

	if req.AdminKey != "" {
		if r.adminTries.blocked(h.cfg.Clock.Now(), adminTries) {
			return nil, ErrRateLimited
		}
		if !hashEq(r.adminHash, hash(req.AdminKey)) {
			r.adminTries.fails++
			return nil, ErrBadAdminKey
		}
		// New device or tab: the admin key takes over the existing admin seat.
		for _, s := range r.seats {
			if s.isAdmin {
				h.refreshName(r, s, req.EncName, req.NameHMAC)
				return h.connect(r, s, rand.Text()), nil
			}
		}
	}

	if req.EncName == "" || req.NameHMAC == "" {
		return nil, ErrNameRequired
	}
	if len(r.seats) >= MaxMembers {
		return nil, ErrRoomFull
	}
	if nameTaken(r, nil, req.NameHMAC) {
		return nil, ErrNameTaken
	}
	s := &seat{id: rand.Text(), encName: req.EncName, nameHMAC: req.NameHMAC, isAdmin: req.AdminKey != ""}
	r.seats[s.id] = s
	h.broadcast(r, s.id, Event{Type: "joined", Seat: s.id, EncName: s.encName})
	return h.connect(r, s, rand.Text()), nil
}

func (r *room) ipTry(now time.Time, key string) *tries {
	if r.ipTries == nil {
		r.ipTries = make(map[string]*tries)
	}
	if len(r.ipTries) > maxTrackedIPs {
		for k, t := range r.ipTries {
			if now.After(t.reset) {
				delete(r.ipTries, k)
			}
		}
	}
	t := r.ipTries[key]
	if t == nil {
		t = &tries{}
		r.ipTries[key] = t
	}
	return t
}

func nameTaken(r *room, self *seat, nameHMAC string) bool {
	for _, s := range r.seats {
		if s != self && s.nameHMAC == nameHMAC {
			return true
		}
	}
	return false
}

// refreshName lets a returning seat re-send its name, e.g. under a key that
// rotated while it was away. Ignored if missing or clashing with another seat.
func (h *Hub) refreshName(r *room, s *seat, encName, nameHMAC string) {
	if encName != "" && nameHMAC != "" && !nameTaken(r, s, nameHMAC) {
		s.encName, s.nameHMAC = encName, nameHMAC
	}
}

// connect binds a fresh connection to the seat, closing any older one.
func (h *Hub) connect(r *room, s *seat, token string) *Session {
	if s.out != nil {
		close(s.out)
	}
	if s.hold != nil {
		s.hold.Stop()
		s.hold = nil
	}
	s.holdGen++
	s.out = make(chan Event, outBuffer)
	s.sessionHash = hash(token)

	members := make([]Member, 0, len(r.seats))
	for _, m := range r.seats {
		members = append(members, Member{Seat: m.id, EncName: m.encName, IsAdmin: m.isAdmin})
	}
	return &Session{
		SeatID: s.id, SessionToken: token, IsAdmin: s.isAdmin, WrappedKey: r.wrappedKey, Members: members, Out: s.out,
		IdleTimeout: h.cfg.IdleTimeout, IdleLeft: r.idleAt.Sub(h.cfg.Clock.Now()), LifetimeLeft: r.endAt.Sub(h.cfg.Clock.Now()),
	}
}

// Message relays an opaque ciphertext to everyone else and resets the idle timer.
func (h *Hub) Message(roomID, seatID, data string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomID]
	if r == nil || r.seats[seatID] == nil {
		return ErrNotFound
	}
	r.idleAt = h.cfg.Clock.Now().Add(h.cfg.IdleTimeout)
	r.idle.Reset(h.cfg.IdleTimeout)
	h.broadcast(r, seatID, Event{Type: "msg", Seat: seatID, Data: data})
	return nil
}

// admin returns the room and seat if the seat is the room's admin.
func (h *Hub) admin(roomID, seatID string) (*room, error) {
	r := h.rooms[roomID]
	if r == nil || r.seats[seatID] == nil {
		return nil, ErrNotFound
	}
	if !r.seats[seatID].isAdmin {
		return nil, ErrNotAdmin
	}
	return r, nil
}

// Clear tells every other member to drop their messages. The server holds none,
// and a clear is not activity, so the idle timer keeps running.
func (h *Hub) Clear(roomID, seatID string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, err := h.admin(roomID, seatID)
	if err != nil {
		return err
	}
	h.broadcast(r, seatID, Event{Type: "cleared"})
	return nil
}

// PasswordChange is what the admin's browser sends for a new password: the server
// never sees the password, only the new salt, wrap(K) and join token.
type PasswordChange struct {
	Salt, WrappedKey, JoinToken string
}

func (r *room) setPassword(p PasswordChange) {
	r.salt, r.wrappedKey, r.joinHash = p.Salt, p.WrappedKey, hash(p.JoinToken)
}

// Kick removes a member and rotates the room key in one step. The kicked seat is
// closed before the new key (wrapped under the old one) goes to everyone left,
// so the kicked person never receives it. Their session token dies with the seat.
func (h *Hub) Kick(roomID, adminSeat, target string, p PasswordChange, rekey string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, err := h.admin(roomID, adminSeat)
	if err != nil {
		return err
	}
	t := r.seats[target]
	if t == nil || t.isAdmin {
		return ErrBadTarget
	}
	if t.out != nil {
		pushLast(t.out, Event{Type: "removed"})
		close(t.out)
		t.out = nil
	}
	if t.hold != nil {
		t.hold.Stop()
	}
	delete(r.seats, target)
	r.setPassword(p)
	h.broadcast(r, "", Event{Type: "kicked", Seat: target, Data: rekey})
	return nil
}

// Rename stores a member's name re-encrypted under a new key after a kick.
func (h *Hub) Rename(roomID, seatID, encName, nameHMAC string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomID]
	if r == nil || r.seats[seatID] == nil {
		return ErrNotFound
	}
	if encName == "" || nameHMAC == "" {
		return ErrNameRequired
	}
	s := r.seats[seatID]
	if nameTaken(r, s, nameHMAC) {
		return ErrNameTaken
	}
	s.encName, s.nameHMAC = encName, nameHMAC
	return nil
}

// ChangePassword swaps in a new salt, wrap(K) and join token hash from the admin.
// Connected members keep going; new joins and reconnects need the new password.
func (h *Hub) ChangePassword(roomID, seatID, salt, wrappedKey, joinToken string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, err := h.admin(roomID, seatID)
	if err != nil {
		return err
	}
	r.setPassword(PasswordChange{salt, wrappedKey, joinToken})
	h.broadcast(r, "", Event{Type: "password_changed"})
	return nil
}

// Disconnect is called when a socket ends. out identifies which connection
// ended, so a late cleanup from a replaced socket is ignored.
func (h *Hub) Disconnect(roomID, seatID string, out <-chan Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomID]
	if r == nil {
		return
	}
	if s := r.seats[seatID]; s != nil && s.out != nil && s.out == out {
		h.drop(r, s)
	}
}

// drop marks a seat as offline; a member's seat is freed after SeatHold, the admin's never.
func (h *Hub) drop(r *room, s *seat) {
	close(s.out)
	s.out = nil
	if s.isAdmin {
		return
	}
	s.holdGen++
	gen := s.holdGen
	s.hold = h.cfg.Clock.AfterFunc(h.cfg.SeatHold, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.rooms[r.id] == r && r.seats[s.id] == s && s.out == nil && s.holdGen == gen {
			h.free(r, s)
		}
	})
}

// Leave is the explicit Leave/Evacuate: frees a member's seat now, or destroys the room for the admin.
func (h *Hub) Leave(roomID, seatID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomID]
	if r == nil || r.seats[seatID] == nil {
		return
	}
	s := r.seats[seatID]
	if s.isAdmin {
		h.destroy(r, ReasonDeleted)
		return
	}
	if s.out != nil {
		close(s.out)
		s.out = nil
	}
	h.free(r, s)
}

func (h *Hub) free(r *room, s *seat) {
	if s.hold != nil {
		s.hold.Stop()
	}
	delete(r.seats, s.id)
	h.broadcast(r, s.id, Event{Type: "left", Seat: s.id})
}

func (h *Hub) Destroy(roomID string, reason Reason) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r := h.rooms[roomID]; r != nil {
		h.destroy(r, reason)
	}
}

func (h *Hub) expire(r *room, reason Reason) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.rooms[r.id] != r {
		return
	}
	// A message may have reset the idle timer while this callback was already queued.
	if reason == ReasonIdle && h.cfg.Clock.Now().Before(r.idleAt) {
		return
	}
	h.destroy(r, reason)
}

func (h *Hub) destroy(r *room, reason Reason) {
	r.idle.Stop()
	r.lifetime.Stop()
	for _, s := range r.seats {
		if s.hold != nil {
			s.hold.Stop()
		}
		if s.out != nil {
			pushLast(s.out, Event{Type: "destroyed", Reason: reason})
			close(s.out)
			s.out = nil
		}
	}
	delete(h.rooms, r.id)
	if r.owner != "" {
		if h.owners[r.owner]--; h.owners[r.owner] <= 0 {
			delete(h.owners, r.owner)
		}
	}
}

// broadcast sends to every connected seat except `except`. A client too slow
// to keep up is dropped rather than blocking the room; the "dropped" marker
// tells its connection to close with a code that makes the client reconnect.
func (h *Hub) broadcast(r *room, except string, e Event) {
	for _, s := range r.seats {
		if s.id == except || s.out == nil {
			continue
		}
		select {
		case s.out <- e:
		default:
			pushLast(s.out, Event{Type: "dropped"})
			h.drop(r, s)
		}
	}
}

// pushLast queues a final event even when the queue is full, by dropping the
// oldest pending ones; whoever is being cut off won't need those anyway.
// Only the hub sends on these channels, under its lock, so this can't block.
func pushLast(ch chan Event, e Event) {
	for {
		select {
		case ch <- e:
			return
		default:
			select {
			case <-ch:
			default:
			}
		}
	}
}
