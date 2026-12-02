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
		cfg.IdleTimeout = time.Minute
	}
	if cfg.SeatHold == 0 {
		cfg.SeatHold = time.Minute
	}
	if cfg.MaxRooms == 0 {
		cfg.MaxRooms = 100
	}
	return NewHub(cfg)
}

func mustCreate(t *testing.T, h *Hub, lifetime time.Duration) string {
	t.Helper()
	id, err := h.Create("salt", "wrapped", joinTok, adminKey, lifetime)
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

func waitGone(t *testing.T, h *Hub, id string, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for h.Exists(id) {
		if time.Now().After(deadline) {
			t.Fatalf("room %s still exists after %v", id, within)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestIdleTimeoutDestroysRoom(t *testing.T) {
	h := testHub(t, Config{IdleTimeout: 50 * time.Millisecond})
	id := mustCreate(t, h, time.Hour)
	s := mustJoin(t, h, admin(id))

	waitGone(t, h, id, time.Second)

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
	h := testHub(t, Config{IdleTimeout: 80 * time.Millisecond})
	id := mustCreate(t, h, 300*time.Millisecond)
	a := mustJoin(t, h, admin(id))
	start := time.Now()

	for time.Since(start) < 200*time.Millisecond {
		if err := h.Message(id, a.SeatID, "ct"); err != nil {
			t.Fatalf("message: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !h.Exists(id) {
		t.Fatal("messages should keep the room alive past the idle timeout")
	}
	for h.Exists(id) && time.Since(start) < 2*time.Second {
		_ = h.Message(id, a.SeatID, "ct")
		time.Sleep(20 * time.Millisecond)
	}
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
	h := testHub(t, Config{SeatHold: 20 * time.Millisecond})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out)

	h.Disconnect(id, a.SeatID, a.Out)
	time.Sleep(60 * time.Millisecond)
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
	h := testHub(t, Config{SeatHold: 40 * time.Millisecond})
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
	e := waitEvent(t, a.Out)
	if e.Type != "left" || e.Seat != s.SeatID {
		t.Fatalf("got %+v, want left for sam", e)
	}
	if _, err := h.Join(JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: s.SessionToken, EncName: "x", NameHMAC: "y"}); err != nil {
		t.Fatalf("stale session token should fall back to a fresh join, got %v", err)
	}
}

func TestStaleDisconnectAfterReconnectIsIgnored(t *testing.T) {
	h := testHub(t, Config{SeatHold: 20 * time.Millisecond})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out)

	s2 := mustJoin(t, h, JoinRequest{RoomID: id, JoinToken: joinTok, SessionToken: s.SessionToken})
	if _, ok := <-s.Out; ok {
		t.Fatal("old connection's channel should be closed when the seat is reclaimed")
	}
	h.Disconnect(id, s.SeatID, s.Out) // old socket's cleanup arrives late
	time.Sleep(60 * time.Millisecond)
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
	if _, err := h.Create("s", "w", "j", "a", time.Hour); !errors.Is(err, ErrTooManyRooms) {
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
	h := testHub(t, Config{IdleTimeout: 120 * time.Millisecond})
	id := mustCreate(t, h, time.Hour)
	a := mustJoin(t, h, admin(id))
	s := mustJoin(t, h, member(id, "sam"))
	waitEvent(t, a.Out) // joined

	if err := h.Clear(id, s.SeatID); !errors.Is(err, ErrNotAdmin) {
		t.Fatalf("member clear: %v, want ErrNotAdmin", err)
	}
	noEvent(t, a.Out)

	time.Sleep(60 * time.Millisecond)
	if err := h.Clear(id, a.SeatID); err != nil {
		t.Fatal(err)
	}
	if e := waitEvent(t, s.Out); e.Type != "cleared" {
		t.Fatalf("got %+v, want cleared", e)
	}
	noEvent(t, a.Out)
	waitGone(t, h, id, 100*time.Millisecond) // the clear didn't buy more idle time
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

	if _, err := h.Unlock(id, joinTok); !errors.Is(err, ErrNotFound) {
		t.Fatalf("old token: %v, want ErrNotFound", err)
	}
	if w, err := h.Unlock(id, "join2"); err != nil || w != "wrapped2" {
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
