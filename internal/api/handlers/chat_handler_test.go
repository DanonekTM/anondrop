package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/mock"

	"secrets-share/internal/captcha"
	"secrets-share/internal/chat"
)

const (
	tJoin  = "join-token"
	tAdmin = "ADM-AAAA-BBBB-CCCC-DDDD-EEEE"
)

func chatServer(t *testing.T, cfg chat.Config) *httptest.Server {
	t.Helper()
	return chatServerWithCaptcha(t, cfg, nil)
}

func chatServerWithCaptcha(t *testing.T, cfg chat.Config, verifier captcha.TurnstileVerifier) *httptest.Server {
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
	gin.SetMode(gin.TestMode)
	r := gin.New()
	h := NewChatHandler(chat.NewHub(cfg), verifier, []string{"http://localhost:3000"})
	r.POST("/api/chat", h.CreateRoom)
	r.GET("/api/chat/ws", h.Socket)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return srv
}

func createRoom(t *testing.T, srv *httptest.Server, lifetime string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]string{
		"salt": "c2FsdA==", "wrappedKey": "d3JhcHBlZA==", "joinToken": tJoin, "adminKey": tAdmin, "lifetime": lifetime,
	})
	resp, err := http.Post(srv.URL+"/api/chat", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out struct{ RoomID string }
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if resp.StatusCode != http.StatusCreated || out.RoomID == "" {
		t.Fatalf("create: status %d, body %+v", resp.StatusCode, out)
	}
	return out.RoomID
}

type client struct {
	t    *testing.T
	conn *websocket.Conn
}

func dial(t *testing.T, srv *httptest.Server) *client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/api/chat/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return &client{t: t, conn: conn}
}

func (c *client) send(f map[string]any) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, c.conn, f); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) read() (map[string]any, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var f map[string]any
	err := wsjson.Read(ctx, c.conn, &f)
	return f, err
}

func (c *client) expect(typ string) map[string]any {
	c.t.Helper()
	f, err := c.read()
	if err != nil {
		c.t.Fatalf("waiting for %q: %v", typ, err)
	}
	if f["type"] != typ {
		c.t.Fatalf("got %v, want type %q", f, typ)
	}
	return f
}

func (c *client) expectClose(code websocket.StatusCode) string {
	c.t.Helper()
	for {
		f, err := c.read()
		if err == nil {
			if f["type"] == "destroyed" {
				continue
			}
			c.t.Fatalf("got frame %v, want close %d", f, code)
		}
		var ce websocket.CloseError
		if !errors.As(err, &ce) || ce.Code != code {
			c.t.Fatalf("got %v, want close %d", err, code)
		}
		return ce.Reason
	}
}

// silent asserts nothing arrives. A timed-out read closes the socket, so call it last.
func (c *client) silent() {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	var f map[string]any
	if err := wsjson.Read(ctx, c.conn, &f); err == nil {
		c.t.Fatalf("unexpected frame %v", f)
	}
}

// enter runs the handshake: hello → salt, auth → key, join → welcome.
func enter(t *testing.T, srv *httptest.Server, room string, join map[string]any) (*client, map[string]any) {
	t.Helper()
	c := dial(t, srv)
	c.send(map[string]any{"type": "hello", "roomId": room})
	if s := c.expect("salt"); s["salt"] != "c2FsdA==" {
		t.Fatalf("salt frame %v", s)
	}
	c.send(map[string]any{"type": "auth", "joinToken": tJoin})
	if k := c.expect("key"); k["wrappedKey"] != "d3JhcHBlZA==" {
		t.Fatalf("key frame %v", k)
	}
	join["type"] = "join"
	c.send(join)
	return c, c.expect("welcome")
}

func asAdmin(name string) map[string]any {
	return map[string]any{"encName": "enc-" + name, "nameHMAC": "mac-" + name, "adminKey": tAdmin}
}

func asMember(name string) map[string]any {
	return map[string]any{"encName": "enc-" + name, "nameHMAC": "mac-" + name}
}

func TestChatCreateRejectsUnknownLifetime(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	body := `{"salt":"s","wrappedKey":"w","joinToken":"j","adminKey":"a","lifetime":"2h"}`
	resp, err := http.Post(srv.URL+"/api/chat", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status %d, want 400", resp.StatusCode)
	}
}

func TestChatAdminKeyGrantsAdminOnFreshConnection(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")

	_, w := enter(t, srv, room, asAdmin("ann"))
	if w["isAdmin"] != true || w["sessionToken"] == "" || w["seat"] == "" {
		t.Fatalf("welcome %v", w)
	}
	// Durations, not timestamps, so a wrong client clock doesn't matter.
	if w["idleTimeoutMs"] != float64(time.Minute.Milliseconds()) || w["idleMs"].(float64) <= 0 || w["lifetimeMs"].(float64) <= float64(59*time.Minute.Milliseconds()) {
		t.Fatalf("welcome times %v", w)
	}
}

func TestChatWrongAdminKeyRejectedAndRateLimited(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	c := dial(t, srv)
	c.send(map[string]any{"type": "hello", "roomId": room})
	c.expect("salt")
	c.send(map[string]any{"type": "auth", "joinToken": tJoin})
	c.expect("key")

	bad := asAdmin("ann")
	bad["type"] = "join"
	bad["adminKey"] = "ADM-0000-0000-0000-0000-0000"
	for i := 0; i < 5; i++ {
		c.send(bad)
		if e := c.expect("error"); e["code"] != "bad_admin_key" {
			t.Fatalf("attempt %d: %v", i, e)
		}
	}
	c.send(bad)
	c.expectClose(StatusRateLimited)

	// The limit is per room, so a new connection can't reset it, even with the right key.
	c2 := dial(t, srv)
	c2.send(map[string]any{"type": "hello", "roomId": room})
	c2.expect("salt")
	c2.send(map[string]any{"type": "auth", "joinToken": tJoin})
	c2.expect("key")
	good := asAdmin("ann")
	good["type"] = "join"
	c2.send(good)
	c2.expectClose(StatusRateLimited)
}

func TestChatWrongTokenLooksLikeUnknownRoom(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")

	unknown := dial(t, srv)
	unknown.send(map[string]any{"type": "hello", "roomId": "NOSUCHROOM"})
	r1 := unknown.expectClose(StatusNotFound)

	wrong := dial(t, srv)
	wrong.send(map[string]any{"type": "hello", "roomId": room})
	wrong.expect("salt")
	wrong.send(map[string]any{"type": "auth", "joinToken": "guess"})
	r2 := wrong.expectClose(StatusNotFound)

	if r1 != r2 {
		t.Fatalf("close reasons differ: %q vs %q", r1, r2)
	}
}

func TestChatMessageRelayedToRoomOnlyWithSenderSeat(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	other := createRoom(t, srv, "1h")

	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, sw := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")
	outsider, _ := enter(t, srv, other, asAdmin("olga"))

	sam.send(map[string]any{"type": "msg", "data": "ciphertext", "seat": "forged"})

	m := admin.expect("msg")
	if m["data"] != "ciphertext" || m["seat"] != sw["seat"] {
		t.Fatalf("got %v, want data from seat %v", m, sw["seat"])
	}
	sam.silent()
	outsider.silent()
}

func TestChatJoinedSentToOthersNotJoiner(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))

	sam, w := enter(t, srv, room, asMember("sam"))
	if members, _ := w["members"].([]any); len(members) != 2 {
		t.Fatalf("welcome members %v, want 2", w["members"])
	}

	j := admin.expect("joined")
	if j["seat"] != w["seat"] || j["encName"] != "enc-sam" {
		t.Fatalf("joined %v", j)
	}
	sam.silent()
}

func TestChatDuplicateNameCanRetry(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	enter(t, srv, room, asAdmin("ann"))

	c := dial(t, srv)
	c.send(map[string]any{"type": "hello", "roomId": room})
	c.expect("salt")
	c.send(map[string]any{"type": "auth", "joinToken": tJoin})
	c.expect("key")
	dup := asMember("ann")
	dup["type"] = "join"
	c.send(dup)
	if e := c.expect("error"); e["code"] != "name_taken" {
		t.Fatalf("got %v", e)
	}
	ok := asMember("bob")
	ok["type"] = "join"
	c.send(ok)
	c.expect("welcome")
}

func TestChatOversizedMessageRejected(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, _ := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	sam.send(map[string]any{"type": "msg", "data": strings.Repeat("A", maxMessageBytes+1)})
	if e := sam.expect("error"); e["code"] != "too_long" {
		t.Fatalf("got %v", e)
	}
	admin.silent()
}

func TestChatExpiryClosesAllSockets(t *testing.T) {
	srv := chatServer(t, chat.Config{IdleTimeout: 100 * time.Millisecond})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, _ := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	if d := sam.expect("destroyed"); d["reason"] != "idle" {
		t.Fatalf("got %v", d)
	}
	sam.expectClose(StatusRoomDestroyed)
	admin.expectClose(StatusRoomDestroyed)
}

func TestChatAdminLeaveDestroysRoom(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, _ := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	admin.send(map[string]any{"type": "leave"})
	if d := sam.expect("destroyed"); d["reason"] != "deleted" {
		t.Fatalf("got %v", d)
	}
	sam.expectClose(StatusRoomDestroyed)
}

func TestChatMemberLeaveNotifiesOthers(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, w := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	sam.send(map[string]any{"type": "leave"})
	if l := admin.expect("left"); l["seat"] != w["seat"] {
		t.Fatalf("got %v", l)
	}
	sam.expectClose(StatusLeft)
}

func TestChatCreateRequiresCaptchaWhenEnabled(t *testing.T) {
	verifier := new(MockTurnstileClient)
	verifier.On("Verify", "good", mock.Anything).Return(&captcha.TurnstileResponse{Success: true}, nil)
	verifier.On("Verify", mock.Anything, mock.Anything).Return(&captcha.TurnstileResponse{Success: false}, nil)
	srv := chatServerWithCaptcha(t, chat.Config{}, verifier)

	post := func(token string) int {
		body := `{"salt":"s","wrappedKey":"w","joinToken":"j","adminKey":"a","lifetime":"1h","captchaToken":"` + token + `"}`
		resp, err := http.Post(srv.URL+"/api/chat", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := post("bad"); code != http.StatusBadRequest {
		t.Fatalf("bad captcha: status %d, want 400", code)
	}
	if code := post("good"); code != http.StatusCreated {
		t.Fatalf("good captcha: status %d, want 201", code)
	}
}

func TestChatAllowsConfiguredOriginsOnly(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/chat/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	ok, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"http://localhost:3000"}}})
	if err != nil {
		t.Fatalf("allowed origin refused: %v", err)
	}
	ok.CloseNow()

	if c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://evil.example"}}}); err == nil {
		c.CloseNow()
		t.Fatal("foreign origin was accepted")
	}
}

func TestChatJoinWithoutNameAsksForOne(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	c := dial(t, srv)
	c.send(map[string]any{"type": "hello", "roomId": room})
	c.expect("salt")
	c.send(map[string]any{"type": "auth", "joinToken": tJoin})
	c.expect("key")
	c.send(map[string]any{"type": "join", "sessionToken": "expired"})
	if e := c.expect("error"); e["code"] != "name_required" {
		t.Fatalf("got %v", e)
	}
	named := asMember("sam")
	named["type"] = "join"
	c.send(named)
	c.expect("welcome")
}

func TestChatClearOnlyFromAdmin(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, _ := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	sam.send(map[string]any{"type": "clear"})
	if e := sam.expect("error"); e["code"] != "not_admin" {
		t.Fatalf("got %v", e)
	}

	admin.send(map[string]any{"type": "clear"})
	sam.expect("cleared")
	admin.silent() // last: a timed-out read closes the socket. Neither clear reached the admin.
}

func TestChatChangePassword(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, sw := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	change := map[string]any{"type": "password", "salt": "bmV3c2FsdA==", "wrappedKey": "bmV3d3JhcA==", "joinToken": "new-token"}
	sam.send(change)
	if e := sam.expect("error"); e["code"] != "not_admin" {
		t.Fatalf("got %v", e)
	}
	admin.send(change)
	admin.expect("password_changed")
	sam.expect("password_changed")

	old := dial(t, srv)
	old.send(map[string]any{"type": "hello", "roomId": room})
	old.expect("salt")
	old.send(map[string]any{"type": "auth", "joinToken": tJoin})
	old.expectClose(StatusNotFound)

	fresh := dial(t, srv)
	fresh.send(map[string]any{"type": "hello", "roomId": room})
	if s := fresh.expect("salt"); s["salt"] != "bmV3c2FsdA==" {
		t.Fatalf("salt %v", s)
	}
	fresh.send(map[string]any{"type": "auth", "joinToken": "new-token"})
	if k := fresh.expect("key"); k["wrappedKey"] != "bmV3d3JhcA==" {
		t.Fatalf("key %v", k)
	}

	sam.send(map[string]any{"type": "msg", "data": "after change"})
	if m := admin.expect("msg"); m["seat"] != sw["seat"] {
		t.Fatalf("got %v", m)
	}
}

func TestChatKickedClientNeverGetsNewKey(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, sw := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")
	bob, _ := enter(t, srv, room, asMember("bob"))
	admin.expect("joined")
	sam.expect("joined")

	admin.send(map[string]any{
		"type": "kick", "seat": sw["seat"], "data": "k2-under-k",
		"salt": "bmV3c2FsdA==", "wrappedKey": "bmV3d3JhcA==", "joinToken": "new-token",
	})

	sam.expect("removed")
	sam.expectClose(StatusLeft)
	for _, c := range []*client{admin, bob} {
		if k := c.expect("kicked"); k["seat"] != sw["seat"] || k["data"] != "k2-under-k" {
			t.Fatalf("got %v", k)
		}
	}

	bob.send(map[string]any{"type": "rename", "encName": "enc2-bob", "nameHMAC": "mac2-bob"})
	bob.send(map[string]any{"type": "msg", "data": "after kick"})
	admin.expect("msg")
}

func TestChatJoinGuessesClosedAsRateLimited(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	for i := 0; i < 10; i++ {
		c := dial(t, srv)
		c.send(map[string]any{"type": "hello", "roomId": room})
		c.expect("salt")
		c.send(map[string]any{"type": "auth", "joinToken": "guess"})
		c.expectClose(StatusNotFound)
	}
	c := dial(t, srv)
	c.send(map[string]any{"type": "hello", "roomId": room})
	c.expect("salt")
	c.send(map[string]any{"type": "auth", "joinToken": tJoin})
	c.expectClose(StatusRateLimited)
}

func TestChatCreateLimitsOpenRoomsPerIP(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	for i := 0; i < chat.RoomsPerOwner; i++ {
		createRoom(t, srv, "1h")
	}
	body := `{"salt":"s","wrappedKey":"w","joinToken":"j","adminKey":"a","lifetime":"1h"}`
	resp, err := http.Post(srv.URL+"/api/chat", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429", resp.StatusCode)
	}
}

func TestChatMessageFloodIsDropped(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, _ := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	for i := 0; i < maxMsgsPerWindow+1; i++ {
		sam.send(map[string]any{"type": "msg", "data": "x"})
	}
	if e := sam.expect("error"); e["code"] != "too_fast" {
		t.Fatalf("got %v", e)
	}
	for i := 0; i < maxMsgsPerWindow; i++ {
		admin.expect("msg")
	}
	admin.silent()
}

func TestChatEveryFrameTypeCountsTowardTheRateLimitButLeaveAlwaysWorks(t *testing.T) {
	srv := chatServer(t, chat.Config{})
	room := createRoom(t, srv, "1h")
	admin, _ := enter(t, srv, room, asAdmin("ann"))
	sam, sw := enter(t, srv, room, asMember("sam"))
	admin.expect("joined")

	for i := 0; i < maxMsgsPerWindow+1; i++ {
		sam.send(map[string]any{"type": "noise", "data": strings.Repeat("x", 1000)})
	}
	if e := sam.expect("error"); e["code"] != "too_fast" {
		t.Fatalf("got %v", e)
	}

	sam.send(map[string]any{"type": "leave"})
	if l := admin.expect("left"); l["seat"] != sw["seat"] {
		t.Fatalf("got %v", l)
	}
}
