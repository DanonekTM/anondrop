package chat

import (
	"errors"
	"fmt"
	"testing"
	"time"
)

const (
	joinTok  = "join-token"
	adminKey = "ADM-AAAA-BBBB-CCCC-DDDD-EEEE"
)

func testHub(t *testing.T, cfg Config) *Hub {
	t.Helper()
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = 30 * time.Minute
	}
	if cfg.SeatHold == 0 {
		cfg.SeatHold = 2 * time.Minute
	}
	if cfg.MaxRooms == 0 {
		cfg.MaxRooms = 100
	}
	if cfg.Clock == nil {
		cfg.Clock = newFakeClock()
	}
	return NewHub(cfg)
}

// advance moves the hub's fake clock, firing any timers that come due.
func advance(h *Hub, d time.Duration) { h.cfg.Clock.(*fakeClock).Advance(d) }

func mustCreate(t *testing.T, h *Hub, lifetime time.Duration) string {
	t.Helper()
	id, err := h.Create("salt", "wrapped", joinTok, adminKey, lifetime, "")
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return id
}

func mustJoin(t *testing.T, h *Hub, req JoinRequest) *Session {
	t.Helper()
	s, err := h.Join(req)
	if err != nil {
		t.Fatalf("join %+v: %v", req, err)
	}
	return s
}

func member(room, name string) JoinRequest {
	return JoinRequest{RoomID: room, JoinToken: joinTok, EncName: "enc-" + name, NameHMAC: "mac-" + name}
}

func admin(room string) JoinRequest {
	r := member(room, "admin")
	r.AdminKey = adminKey
	return r
}

// waitEvent returns the next event, skipping nothing; fails after a second.
func waitEvent(t *testing.T, out <-chan Event) Event {
	t.Helper()
	select {
	case e, ok := <-out:
		if !ok {
			t.Fatal("channel closed, wanted an event")
		}
		return e
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for event")
	}
	return Event{}
}

func noEvent(t *testing.T, out <-chan Event) {
	t.Helper()
	select {
	case e := <-out:
		t.Fatalf("unexpected event %+v", e)
	case <-time.After(30 * time.Millisecond):
	}
}

func TestIdleTimeoutDestroysRoom(t *testing.T) {
	h := testHub(t, Config{IdleTimeout: 30 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	s := mustJoin(t, h, admin(id))

	advance(h, 29*time.Minute)
	if !h.Exists(id) {
		t.Fatal("room gone before the idle timeout")
	}
	advance(h, time.Minute)
	if h.Exists(id) {
		t.Fatal("room still there after the idle timeout")
	}

	e := waitEvent(t, s.Out)
	if e.Type != "destroyed" || e.Reason != ReasonIdle {
		t.Fatalf("got %+v, want destroyed/idle", e)
	}
	if _, ok := <-s.Out; ok {
		t.Fatal("channel should be closed after destroy")
	}
	if _, err := h.Join(member(id, "late")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("join after destroy: %v, want ErrNotFound", err)
	}
}

func TestMessageResetsIdleButNotLifetime(t *testing.T) {
	h := testHub(t, Config{IdleTimeout: 30 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))

	for i := 0; i < 2; i++ { // a message every 20 minutes, 40 minutes in total
		advance(h, 20*time.Minute)
		if err := h.Message(id, a.SeatID, "ct"); err != nil {
			t.Fatalf("message: %v", err)
		}
	}
	if !h.Exists(id) {
		t.Fatal("messages should keep the room alive past the idle timeout")
	}
	advance(h, 20*time.Minute) // 60 minutes: the lifetime
	if h.Exists(id) {
		t.Fatal("room should die at its lifetime even with constant messages")
	}
	var last Event
	for e := range a.Out {
		last = e
	}
	if last.Type != "destroyed" || last.Reason != ReasonLifetime {
		t.Fatalf("last event %+v, want destroyed/lifetime", last)
	}
}

func TestWrongJoinTokenLooksLikeUnknownRoom(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	bad := member(id, "sam")
	bad.JoinToken = "nope"

	if _, err := h.Join(bad); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wrong token: %v, want ErrNotFound", err)
	}
	if _, err := h.Join(member("no-such-room", "sam")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown room: %v, want ErrNotFound", err)
	}
}

func TestWrongAdminKeyRejected(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	req := admin(id)
	req.AdminKey = "ADM-0000-0000-0000-0000-0000"

	if _, err := h.Join(req); !errors.Is(err, ErrBadAdminKey) {
		t.Fatalf("got %v, want ErrBadAdminKey", err)
	}
}

func TestJoinReturnsRoomStateAndNotifiesOthers(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	if !a.IsAdmin || a.WrappedKey != "wrapped" || a.SessionToken == "" {
		t.Fatalf("admin session %+v", a)
	}

	s := mustJoin(t, h, member(id, "sam"))
	if s.IsAdmin {
		t.Fatal("plain member must not be admin")
	}
	if len(s.Members) != 2 {
		t.Fatalf("members %+v, want 2", s.Members)
	}

	e := waitEvent(t, a.Out)
	if e.Type != "joined" || e.Seat != s.SeatID || e.EncName != "enc-sam" {
		t.Fatalf("admin got %+v, want joined for sam", e)
	}
	noEvent(t, s.Out)
}

func TestMessageGoesToOthersTaggedWithSender(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out) // joined

	other := mustCreate(t, h, time.Hour)
	o := mustJoin(t, h, admin(other))

	if err := h.Message(id, s.SeatID, "ct"); err != nil {
		t.Fatal(err)
	}
	e := waitEvent(t, a.Out)
	if e.Type != "msg" || e.Seat != s.SeatID || e.Data != "ct" {
		t.Fatalf("got %+v", e)
	}
	noEvent(t, s.Out)
	noEvent(t, o.Out)
}

func TestDuplicateNameRejectedUntilSeatFreed(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	mustJoin(t, h, admin(id))
	sam := mustJoin(t, h, member(id, "sam"))

	if _, err := h.Join(member(id, "sam")); !errors.Is(err, ErrNameTaken) {
		t.Fatalf("got %v, want ErrNameTaken", err)
	}
	h.Leave(id, sam.SeatID)
	mustJoin(t, h, member(id, "sam"))
}

func TestSixthMemberRejected(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	mustJoin(t, h, admin(id))
	for i := 0; i < MaxMembers-1; i++ {
		mustJoin(t, h, member(id, fmt.Sprint(i)))
	}
	if _, err := h.Join(member(id, "sixth")); !errors.Is(err, ErrRoomFull) {
		t.Fatalf("got %v, want ErrRoomFull", err)
	}
}

func TestAdminLeaveDestroysButDisconnectDoesNot(t *testing.T) {
	h := testHub(t, Config{SeatHold: 2 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out)

	h.Disconnect(id, a.SeatID, a.Out)
	advance(h, 5*time.Minute)
	if !h.Exists(id) {
		t.Fatal("admin disconnect must not destroy the room")
	}
	a2 := mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: a.SessionToken})
	if a2.SeatID != a.SeatID || !a2.IsAdmin {
		t.Fatalf("admin seat not kept after hold: %+v", a2)
	}

	h.Leave(id, a2.SeatID)
	if h.Exists(id) {
		t.Fatal("admin leave must destroy the room")
	}
	e := waitEvent(t, s.Out)
	if e.Type != "destroyed" || e.Reason != ReasonDeleted {
		t.Fatalf("member got %+v, want destroyed/deleted", e)
	}
}

func TestReconnectKeepsSeatAndHoldExpiryFreesIt(t *testing.T) {
	h := testHub(t, Config{SeatHold: 2 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out) // joined

	// Reconnect within the hold: same seat, no notices.
	h.Disconnect(id, s.SeatID, s.Out)
	s2 := mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: s.SessionToken})
	if s2.SeatID != s.SeatID || s2.IsAdmin {
		t.Fatalf("reconnect got %+v", s2)
	}
	noEvent(t, a.Out)

	// Stay away past the hold: seat freed, others told.
	h.Disconnect(id, s2.SeatID, s2.Out)
	advance(h, time.Minute)
	noEvent(t, a.Out)
	advance(h, time.Minute)
	e := waitEvent(t, a.Out)
	if e.Type != "left" || e.Seat != s.SeatID {
		t.Fatalf("got %+v, want left for sam", e)
	}
	if _, err := h.Join(JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: s.SessionToken, EncName: "x", NameHMAC: "y"}); err != nil {
		t.Fatalf("stale session token should fall back to a fresh join, got %v", err)
	}
}

func TestStaleDisconnectAfterReconnectIsIgnored(t *testing.T) {
	h := testHub(t, Config{SeatHold: 2 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out)

	s2 := mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: s.SessionToken})
	if _, ok := <-s.Out; ok {
		t.Fatal("old connection's channel should be closed when the seat is reclaimed")
	}
	h.Disconnect(id, s.SeatID, s.Out) // old socket's cleanup arrives late
	advance(h, 5*time.Minute)
	noEvent(t, a.Out)
	if err := h.Message(id, s2.SeatID, "still here"); err != nil {
		t.Fatalf("seat should still be live: %v", err)
	}
}

func TestAdminKeyFromNewDeviceTakesOverAdminSeat(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))

	a2 := mustJoin(t, h, admin(id))
	if a2.SeatID != a.SeatID || !a2.IsAdmin || a2.SessionToken == a.SessionToken {
		t.Fatalf("takeover got %+v", a2)
	}
	if _, ok := <-a.Out; ok {
		t.Fatal("old admin connection should be closed")
	}
}

func TestGlobalRoomCap(t *testing.T) {
	h := testHub(t, Config{MaxRooms: 2})
	mustCreate(t, h, time.Hour)
	id := mustCreate(t, h, time.Hour)
	if _, err := h.Create("s", "w", "j", "a", time.Hour, ""); !errors.Is(err, ErrTooManyRooms) {
		t.Fatalf("got %v, want ErrTooManyRooms", err)
	}
	h.Destroy(id, ReasonDeleted)
	mustCreate(t, h, time.Hour)
}

func TestFreshJoinNeedsAName(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	if _, err := h.Join(JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: "stale"}); !errors.Is(err, ErrNameRequired) {
		t.Fatalf("got %v, want ErrNameRequired", err)
	}
}

func TestClearIsAdminOnlyAndDoesNotResetIdle(t *testing.T) {
	h := testHub(t, Config{IdleTimeout: 30 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out) // joined

	if err := h.Clear(id, s.SeatID); !errors.Is(err, ErrNotAdmin) {
		t.Fatalf("member clear: %v, want ErrNotAdmin", err)
	}
	noEvent(t, a.Out)

	advance(h, 20*time.Minute)
	if err := h.Clear(id, a.SeatID); err != nil {
		t.Fatal(err)
	}
	if e := waitEvent(t, s.Out); e.Type != "cleared" {
		t.Fatalf("got %+v, want cleared", e)
	}
	noEvent(t, a.Out)
	advance(h, 10*time.Minute)
	if h.Exists(id) {
		t.Fatal("the clear must not buy more idle time")
	}
}

func TestChangePassword(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out) // joined

	if err := h.ChangePassword(id, s.SeatID, "salt2", "wrapped2", "join2"); !errors.Is(err, ErrNotAdmin) {
		t.Fatalf("member change: %v, want ErrNotAdmin", err)
	}
	if err := h.ChangePassword(id, a.SeatID, "salt2", "wrapped2", "join2"); err != nil {
		t.Fatal(err)
	}

	if _, err := h.Unlock(id, joinTok, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("old token: %v, want ErrNotFound", err)
	}
	if w, err := h.Unlock(id, "join2", ""); err != nil || w != "wrapped2" {
		t.Fatalf("new token: %q, %v", w, err)
	}
	if salt, _ := h.Salt(id); salt != "salt2" {
		t.Fatalf("salt %q, want salt2", salt)
	}
	for _, out := range []<-chan Event{a.Out, s.Out} {
		if e := waitEvent(t, out); e.Type != "password_changed" {
			t.Fatalf("got %+v, want password_changed", e)
		}
	}
	if err := h.Message(id, s.SeatID, "still here"); err != nil {
		t.Fatalf("connected member should be unaffected: %v", err)
	}
}

func TestKickRevokesSeatAndRekeysOthers(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	b := mustJoin(t, h, member(id, "bob"))
	waitEvent(t, a.Out)
	waitEvent(t, a.Out)
	waitEvent(t, s.Out) // bob joined

	change := PasswordChange{Salt: "salt2", WrappedKey: "wrapped2", JoinToken: "join2"}
	if err := h.Kick(id, s.SeatID, b.SeatID, change, "k2-under-k"); !errors.Is(err, ErrNotAdmin) {
		t.Fatalf("member kick: %v, want ErrNotAdmin", err)
	}
	if err := h.Kick(id, a.SeatID, a.SeatID, change, "k2-under-k"); !errors.Is(err, ErrBadTarget) {
		t.Fatalf("self kick: %v, want ErrBadTarget", err)
	}
	if err := h.Kick(id, a.SeatID, s.SeatID, change, "k2-under-k"); err != nil {
		t.Fatal(err)
	}

	// The kicked seat gets only "removed", never the new key.
	if e := waitEvent(t, s.Out); e.Type != "removed" {
		t.Fatalf("kicked got %+v, want removed", e)
	}
	if e, ok := <-s.Out; ok {
		t.Fatalf("kicked channel should be closed, got %+v", e)
	}
	for _, out := range []<-chan Event{a.Out, b.Out} {
		if e := waitEvent(t, out); e.Type != "kicked" || e.Seat != s.SeatID || e.Data != "k2-under-k" {
			t.Fatalf("got %+v, want kicked with rekey", e)
		}
	}

	// Old password and the kicked session token are both dead.
	if _, err := h.Unlock(id, joinTok, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("old token: %v", err)
	}
	if _, err := h.Join(JoinRequest{RoomID: id, JoinToken: "join2", SessionToken: s.SessionToken}); !errors.Is(err, ErrNameRequired) {
		t.Fatalf("kicked session token reclaimed a seat: %v", err)
	}
}

func TestRenameUnderNewKey(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))

	if err := h.Rename(id, s.SeatID, "enc2-sam", "mac-admin"); !errors.Is(err, ErrNameTaken) {
		t.Fatalf("rename onto another seat's name: %v, want ErrNameTaken", err)
	}
	if err := h.Rename(id, s.SeatID, "enc2-sam", "mac2-sam"); err != nil {
		t.Fatal(err)
	}
	// A held seat that reconnects after a rekey can refresh its name the same way.
	h.Disconnect(id, a.SeatID, a.Out)
	mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: a.SessionToken, EncName: "enc2-admin", NameHMAC: "mac2-admin"})

	late := mustJoin(t, h, member(id, "late"))
	names := map[string]string{}
	for _, m := range late.Members {
		names[m.Seat] = m.EncName
	}
	if names[s.SeatID] != "enc2-sam" || names[a.SeatID] != "enc2-admin" {
		t.Fatalf("members %+v", late.Members)
	}
}

func TestSessionReportsTimeLeft(t *testing.T) {
	h := testHub(t, Config{IdleTimeout: 30 * time.Minute})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	if a.IdleTimeout != 30*time.Minute || a.IdleLeft != 30*time.Minute || a.LifetimeLeft != time.Hour {
		t.Fatalf("session times %v %v %v", a.IdleTimeout, a.IdleLeft, a.LifetimeLeft)
	}

	advance(h, 10*time.Minute)
	if s := mustJoin(t, h, member(id, "sam")); s.IdleLeft != 20*time.Minute || s.LifetimeLeft != 50*time.Minute {
		t.Fatalf("after 10 min: idle %v, lifetime %v", s.IdleLeft, s.LifetimeLeft)
	}
	if err := h.Message(id, a.SeatID, "ct"); err != nil {
		t.Fatal(err)
	}
	if b := mustJoin(t, h, member(id, "bob")); b.IdleLeft != 30*time.Minute {
		t.Fatalf("idle left %v should reset after a message", b.IdleLeft)
	}
}

func TestJoinTokenGuessesAreLimitedPerIP(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	for i := 0; i < joinTriesPerIP; i++ {
		if _, err := h.Unlock(id, fmt.Sprint("guess", i), "6.6.6.6"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("guess %d: %v", i, err)
		}
	}
	if _, err := h.Unlock(id, joinTok, "6.6.6.6"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("guessing IP with the right token: %v, want ErrRateLimited", err)
	}
	// One guesser (say, a kicked member) must not lock everyone else out.
	if _, err := h.Unlock(id, joinTok, "1.1.1.1"); err != nil {
		t.Fatalf("another IP: %v", err)
	}
	other := mustCreate(t, h, time.Hour)
	if _, err := h.Unlock(other, joinTok, "6.6.6.6"); err != nil {
		t.Fatalf("another room must not be affected: %v", err)
	}
}

func TestJoinTokenGuessesFromManyIPsLockTheRoom(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	for i := 0; i < joinTriesPerRoom; i++ {
		_, _ = h.Unlock(id, "guess", fmt.Sprint("10.0.0.", i))
	}
	if _, err := h.Unlock(id, joinTok, "1.1.1.1"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("after %d guesses from many IPs: %v, want ErrRateLimited", joinTriesPerRoom, err)
	}
}

func TestRoomsPerOwnerCap(t *testing.T) {
	h := testHub(t, Config{})
	var ids []string
	for i := 0; i < RoomsPerOwner; i++ {
		id, err := h.Create("s", "w", "j", "a", time.Hour, "1.2.3.4")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if _, err := h.Create("s", "w", "j", "a", time.Hour, "1.2.3.4"); !errors.Is(err, ErrOwnerLimit) {
		t.Fatalf("got %v, want ErrOwnerLimit", err)
	}
	if _, err := h.Create("s", "w", "j", "a", time.Hour, "5.6.7.8"); err != nil {
		t.Fatalf("other owner: %v", err)
	}
	h.Destroy(ids[0], ReasonDeleted)
	if _, err := h.Create("s", "w", "j", "a", time.Hour, "1.2.3.4"); err != nil {
		t.Fatalf("after one room is gone: %v", err)
	}
}

func TestReturningSeatCannotTakeAnotherSeatsName(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	mustJoin(t, h, admin(id))
	sam := mustJoin(t, h, member(id, "sam"))
	bob := mustJoin(t, h, member(id, "bob"))

	h.Disconnect(id, bob.SeatID, bob.Out)
	mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: bob.SessionToken, EncName: "enc-sam-again", NameHMAC: "mac-sam"})

	late := mustJoin(t, h, member(id, "late"))
	for _, m := range late.Members {
		if m.Seat == bob.SeatID && m.EncName != "enc-bob" {
			t.Fatalf("bob's seat took the name %q", m.EncName)
		}
		if m.Seat == sam.SeatID && m.EncName != "enc-sam" {
			t.Fatalf("sam's name changed to %q", m.EncName)
		}
	}
}

// drain reads everything left on a seat's channel until it is closed.
func drain(t *testing.T, out <-chan Event) []Event {
	t.Helper()
	var got []Event
	for {
		select {
		case e, ok := <-out:
			if !ok {
				return got
			}
			got = append(got, e)
		case <-time.After(time.Second):
			t.Fatal("channel never closed")
		}
	}
}

func TestSlowClientIsToldToReconnectAndKeepsItsSeat(t *testing.T) {
	h := testHub(t, Config{})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam")) // never reads
	waitEvent(t, a.Out)

	for i := 0; i <= outBuffer; i++ {
		if err := h.Message(id, a.SeatID, "ct"); err != nil {
			t.Fatal(err)
		}
	}
	got := drain(t, s.Out)
	if last := got[len(got)-1]; last.Type != "dropped" {
		t.Fatalf("last event %+v, want dropped", last)
	}
	back := mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: s.SessionToken})
	if back.SeatID != s.SeatID {
		t.Fatal("a dropped client should get its seat back")
	}
}

func TestFinalNoticesSurviveAFullQueue(t *testing.T) {
	for _, tc := range []struct {
		name string
		end  func(h *Hub, id, adminSeat, target string)
		want string
	}{
		{"kick", func(h *Hub, id, adminSeat, target string) {
			_ = h.Kick(id, adminSeat, target, PasswordChange{"s", "w", "j"}, "k2")
		}, "removed"},
		{"destroy", func(h *Hub, id, _, _ string) { h.Destroy(id, ReasonDeleted) }, "destroyed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := testHub(t, Config{})
			id := mustCreate(t, h, time.Hour)
			a := mustJoin(t, h, admin(id))
			s := mustJoin(t, h, member(id, "sam"))
			waitEvent(t, a.Out)
			for i := 0; i < outBuffer; i++ { // exactly full, not yet dropped
				_ = h.Message(id, a.SeatID, "ct")
			}

			tc.end(h, id, a.SeatID, s.SeatID)

			got := drain(t, s.Out)
			if last := got[len(got)-1]; last.Type != tc.want {
				t.Fatalf("last event %+v, want %s", last, tc.want)
			}
		})
	}
}
