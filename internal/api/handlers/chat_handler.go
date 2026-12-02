package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/gin-gonic/gin"

	"secrets-share/internal/captcha"
	"secrets-share/internal/chat"
)

// Close codes the browser uses to tell the user what happened.
const (
	StatusRoomDestroyed websocket.StatusCode = 4000 // followed a "destroyed" frame with the reason
	StatusLeft          websocket.StatusCode = 4001 // left, removed, or replaced by a newer connection
	StatusTooSlow       websocket.StatusCode = 4002 // couldn't keep up; the client reconnects
	StatusBadRequest    websocket.StatusCode = 4400
	StatusNotFound      websocket.StatusCode = 4404 // unknown room or wrong password: deliberately the same
	StatusRoomFull      websocket.StatusCode = 4409
	StatusRateLimited   websocket.StatusCode = 4429
)

const (
	// 4,000 chars of UTF-8 (up to 16 KB) as JSON, AES-GCM and base64 stays under this.
	maxMessageBytes  = 24 << 10
	maxFrameBytes    = 32 << 10
	maxFieldBytes    = 1 << 10 // salt, keys, tokens, encrypted names
	handshakeTimeout = 30 * time.Second
	maxMsgsPerWindow = 30 // frames per connection per window; extras are dropped with "too_fast"
	msgWindow        = 10 * time.Second
	pingInterval     = 30 * time.Second
	writeTimeout     = 10 * time.Second
)

var chatLifetimes = map[string]time.Duration{
	"1h":  time.Hour,
	"6h":  6 * time.Hour,
	"12h": 12 * time.Hour,
	"24h": 24 * time.Hour,
}

type ChatHandler struct {
	hub     *chat.Hub
	captcha captcha.TurnstileVerifier // nil when captcha is disabled
	origins []string                  // extra hosts allowed to open the socket; same-origin always is
}

// NewChatHandler takes the CORS allowed origins (full URLs) so a dev frontend on
// another port can connect; every other cross-site page is refused.
func NewChatHandler(hub *chat.Hub, verifier captcha.TurnstileVerifier, allowedOrigins []string) *ChatHandler {
	var hosts []string
	for _, o := range allowedOrigins {
		if u, err := url.Parse(o); err == nil && u.Host != "" {
			hosts = append(hosts, u.Host)
		}
	}
	return &ChatHandler{hub: hub, captcha: verifier, origins: hosts}
}

type createRoomRequest struct {
	Salt         string `json:"salt" binding:"required,max=1024"`
	WrappedKey   string `json:"wrappedKey" binding:"required,max=1024"`
	JoinToken    string `json:"joinToken" binding:"required,max=1024"`
	AdminKey     string `json:"adminKey" binding:"required,max=1024"`
	Lifetime     string `json:"lifetime"`
	CaptchaToken string `json:"captchaToken"`
}

func (h *ChatHandler) CreateRoom(c *gin.Context) {
	var req createRoomRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request format"})
		return
	}
	if h.captcha != nil {
		result, err := h.captcha.Verify(req.CaptchaToken, c.ClientIP())
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to verify captcha"})
			return
		}
		if !result.Success {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid captcha"})
			return
		}
	}
	if req.Lifetime == "" {
		req.Lifetime = "12h"
	}
	lifetime, ok := chatLifetimes[req.Lifetime]
	if !ok {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid lifetime"})
		return
	}
	id, err := h.hub.Create(req.Salt, req.WrappedKey, req.JoinToken, req.AdminKey, lifetime, c.ClientIP())
	if errors.Is(err, chat.ErrOwnerLimit) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "You have too many open chat rooms. Delete one or wait for it to expire."})
		return
	}
	if errors.Is(err, chat.ErrTooManyRooms) {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Too many chat rooms right now, try again later"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to create room"})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"roomId": id})
}

// frame is every client→server message and the handshake replies.
type frame struct {
	Type         string        `json:"type"`
	RoomID       string        `json:"roomId,omitempty"`
	Salt         string        `json:"salt,omitempty"`
	JoinToken    string        `json:"joinToken,omitempty"`
	WrappedKey   string        `json:"wrappedKey,omitempty"`
	EncName      string        `json:"encName,omitempty"`
	NameHMAC     string        `json:"nameHMAC,omitempty"`
	SessionToken string        `json:"sessionToken,omitempty"`
	AdminKey     string        `json:"adminKey,omitempty"`
	Data         string        `json:"data,omitempty"`
	Seat         string        `json:"seat,omitempty"`
	IsAdmin      bool          `json:"isAdmin,omitempty"`
	Members      []chat.Member `json:"members,omitempty"`
	IdleTimeout  int64         `json:"idleTimeoutMs,omitempty"`
	IdleLeft     int64         `json:"idleMs,omitempty"`
	LifetimeLeft int64         `json:"lifetimeMs,omitempty"`
	Code         string        `json:"code,omitempty"`
}

func (f frame) tooBig() bool {
	for _, s := range []string{f.RoomID, f.Salt, f.WrappedKey, f.JoinToken, f.EncName, f.NameHMAC, f.SessionToken, f.AdminKey, f.Seat} {
		if len(s) > maxFieldBytes {
			return true
		}
	}
	return false
}

// Socket runs one chat connection. The room ID travels inside the socket, never
// in the URL, so it can't end up in access logs.
//
//	hello{roomId} → salt;  auth{joinToken} → key{wrappedKey};  join{...} → welcome | error
//	then: msg{data} relayed to others; rename{encName,nameHMAC}; leave
//	admin: clear; password{salt,wrappedKey,joinToken}; kick{seat,data=K2 wrapped under K, + password fields}
//	server pushes joined/left/msg/cleared/password_changed/kicked{seat,data}/removed/destroyed
func (h *ChatHandler) Socket(c *gin.Context) {
	// Browsers always send Origin, so a foreign page is refused. Non-browser clients
	// may omit it and are let through: access is proven by the password in the
	// handshake, not by cookies, so a cross-site socket gains nothing.
	conn, err := websocket.Accept(c.Writer, c.Request, &websocket.AcceptOptions{OriginPatterns: h.origins})
	if err != nil {
		return // Accept already wrote the HTTP error
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxFrameBytes)

	sess, roomID, code := h.handshake(c.Request.Context(), conn, c.ClientIP())
	if sess == nil {
		conn.Close(code, closeReason(code))
		return
	}
	defer h.hub.Disconnect(roomID, sess.SeatID, sess.Out)

	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()
	go h.readLoop(ctx, cancel, conn, roomID, sess)

	ping := time.NewTicker(pingInterval)
	defer ping.Stop()
	for {
		select {
		case e, ok := <-sess.Out:
			if !ok {
				conn.Close(StatusLeft, closeReason(StatusLeft))
				return
			}
			if e.Type == "dropped" {
				conn.Close(StatusTooSlow, "too slow")
				return
			}
			if write(ctx, conn, e) != nil {
				return
			}
			if e.Type == "destroyed" {
				conn.Close(StatusRoomDestroyed, string(e.Reason))
				return
			}
		case <-ping.C:
			pctx, pcancel := context.WithTimeout(ctx, writeTimeout)
			err := conn.Ping(pctx)
			pcancel()
			if err != nil {
				return
			}
		case <-ctx.Done():
			return
		}
	}
}

func (h *ChatHandler) handshake(parent context.Context, conn *websocket.Conn, ip string) (*chat.Session, string, websocket.StatusCode) {
	ctx, cancel := context.WithTimeout(parent, handshakeTimeout)
	defer cancel()

	var f frame
	if wsjson.Read(ctx, conn, &f) != nil || f.Type != "hello" || f.tooBig() {
		return nil, "", StatusBadRequest
	}
	roomID := f.RoomID
	salt, err := h.hub.Salt(roomID)
	if err != nil {
		return nil, "", StatusNotFound
	}
	if write(ctx, conn, frame{Type: "salt", Salt: salt}) != nil {
		return nil, "", StatusBadRequest
	}

	if wsjson.Read(ctx, conn, &f) != nil || f.Type != "auth" || f.tooBig() {
		return nil, "", StatusBadRequest
	}
	joinToken := f.JoinToken
	wrapped, err := h.hub.Unlock(roomID, joinToken, ip)
	if errors.Is(err, chat.ErrRateLimited) {
		return nil, "", StatusRateLimited
	}
	if err != nil {
		return nil, "", StatusNotFound
	}
	if write(ctx, conn, frame{Type: "key", WrappedKey: wrapped}) != nil {
		return nil, "", StatusBadRequest
	}

	// Name taken and wrong admin key can be retried on the same socket.
	for {
		f = frame{}
		if wsjson.Read(ctx, conn, &f) != nil || f.Type != "join" || f.tooBig() {
			return nil, "", StatusBadRequest
		}
		sess, err := h.hub.Join(chat.JoinRequest{
			RoomID: roomID, JoinToken: joinToken, EncName: f.EncName, NameHMAC: f.NameHMAC,
			SessionToken: f.SessionToken, AdminKey: f.AdminKey,
		})
		switch {
		case err == nil:
			welcome := frame{
				Type: "welcome", Seat: sess.SeatID, SessionToken: sess.SessionToken, IsAdmin: sess.IsAdmin, Members: sess.Members,
				IdleTimeout: sess.IdleTimeout.Milliseconds(), IdleLeft: sess.IdleLeft.Milliseconds(), LifetimeLeft: sess.LifetimeLeft.Milliseconds(),
			}
			if write(ctx, conn, welcome) != nil {
				h.hub.Disconnect(roomID, sess.SeatID, sess.Out)
				return nil, "", StatusBadRequest
			}
			return sess, roomID, 0
		case errors.Is(err, chat.ErrNameTaken):
			err = write(ctx, conn, frame{Type: "error", Code: "name_taken"})
		case errors.Is(err, chat.ErrBadAdminKey):
			err = write(ctx, conn, frame{Type: "error", Code: "bad_admin_key"})
		case errors.Is(err, chat.ErrNameRequired):
			err = write(ctx, conn, frame{Type: "error", Code: "name_required"})
		case errors.Is(err, chat.ErrRoomFull):
			return nil, "", StatusRoomFull
		case errors.Is(err, chat.ErrRateLimited):
			return nil, "", StatusRateLimited
		default:
			return nil, "", StatusNotFound
		}
		if err != nil {
			return nil, "", StatusBadRequest
		}
	}
}

func (h *ChatHandler) readLoop(ctx context.Context, done context.CancelFunc, conn *websocket.Conn, roomID string, sess *chat.Session) {
	defer done()
	var sent int
	windowStart := time.Now()
	for {
		var f frame
		if wsjson.Read(ctx, conn, &f) != nil {
			return
		}
		// Every frame counts, so a connection can't make the server parse floods of
		// other types; leave never does, so Evacuate always gets through.
		if f.Type != "leave" {
			if time.Since(windowStart) > msgWindow {
				sent, windowStart = 0, time.Now()
			}
			if sent++; sent > maxMsgsPerWindow {
				if write(ctx, conn, frame{Type: "error", Code: "too_fast"}) != nil {
					return
				}
				continue
			}
		}
		switch f.Type {
		case "msg":
			if len(f.Data) > maxMessageBytes {
				if write(ctx, conn, frame{Type: "error", Code: "too_long"}) != nil {
					return
				}
				continue
			}
			// The seat comes from the session, never from the frame, so senders can't be forged.
			if h.hub.Message(roomID, sess.SeatID, f.Data) != nil {
				return
			}
		case "clear":
			if errors.Is(h.hub.Clear(roomID, sess.SeatID), chat.ErrNotAdmin) {
				if write(ctx, conn, frame{Type: "error", Code: "not_admin"}) != nil {
					return
				}
			}
		case "password":
			code := ""
			if f.Salt == "" || f.WrappedKey == "" || f.JoinToken == "" || f.tooBig() {
				code = "bad_request"
			} else if errors.Is(h.hub.ChangePassword(roomID, sess.SeatID, f.Salt, f.WrappedKey, f.JoinToken), chat.ErrNotAdmin) {
				code = "not_admin"
			}
			if code != "" && write(ctx, conn, frame{Type: "error", Code: code}) != nil {
				return
			}
		case "kick":
			code := ""
			if f.Salt == "" || f.WrappedKey == "" || f.JoinToken == "" || f.Data == "" || len(f.Data) > maxFieldBytes || f.tooBig() {
				code = "bad_request"
			} else {
				p := chat.PasswordChange{Salt: f.Salt, WrappedKey: f.WrappedKey, JoinToken: f.JoinToken}
				switch err := h.hub.Kick(roomID, sess.SeatID, f.Seat, p, f.Data); {
				case errors.Is(err, chat.ErrNotAdmin):
					code = "not_admin"
				case err != nil:
					code = "bad_request"
				}
			}
			if code != "" && write(ctx, conn, frame{Type: "error", Code: code}) != nil {
				return
			}
		case "rename":
			if !f.tooBig() {
				_ = h.hub.Rename(roomID, sess.SeatID, f.EncName, f.NameHMAC) // a clash just keeps the old name
			}
		case "leave":
			// The hub closes sess.Out (or destroys the room); the write loop sends the close frame.
			h.hub.Leave(roomID, sess.SeatID)
			return
		}
	}
}

func write(ctx context.Context, conn *websocket.Conn, v any) error {
	ctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	return wsjson.Write(ctx, conn, v)
}

func closeReason(code websocket.StatusCode) string {
	switch code {
	case StatusLeft:
		return "left"
	case StatusNotFound:
		return "not found"
	case StatusRoomFull:
		return "room full"
	case StatusRateLimited:
		return "too many attempts"
	default:
		return "bad request"
	}
}
