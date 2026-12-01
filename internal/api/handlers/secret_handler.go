package handlers

import (
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"secrets-share/internal/captcha"
	"secrets-share/internal/config"
	"secrets-share/internal/encryption"
	"secrets-share/internal/logger"
	"secrets-share/internal/models"
	"secrets-share/internal/storage/file"
	"secrets-share/internal/storage/redis"
)

var (
	// UUID regex pattern
	uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

	// expiryOptions are the lifetimes a client may pick; the server computes the expiry time itself.
	expiryOptions = map[string]time.Duration{
		"10m": 10 * time.Minute,
		"30m": 30 * time.Minute,
		"1h":  time.Hour,
		"24h": 24 * time.Hour,
		"7d":  7 * 24 * time.Hour,
	}
)

const defaultExpiry = "10m"

// SecretAPIHandler handles HTTP requests for secrets
type SecretAPIHandler struct {
	fileStore     *file.FileStore
	redisStore    *redis.RedisStore
	encryptor     *encryption.Encryptor
	captchaClient captcha.TurnstileVerifier
	config        *config.Config
}

// NewSecretAPIHandler creates a new SecretAPIHandler
func NewSecretAPIHandler(
	fileStore *file.FileStore,
	redisStore *redis.RedisStore,
	encryptor *encryption.Encryptor,
	captchaClient captcha.TurnstileVerifier,
	config *config.Config,
) *SecretAPIHandler {
	return &SecretAPIHandler{
		fileStore:     fileStore,
		redisStore:    redisStore,
		encryptor:     encryptor,
		captchaClient: captchaClient,
		config:        config,
	}
}

// APISecretResponse represents a secret in responses
type APISecretResponse struct {
	ID string `json:"id"`
}

// APISecretContentResponse represents a secret's content in responses
type APISecretContentResponse struct {
	EncryptedContent   models.EncryptedContent `json:"encryptedContent"`
	ExpiresAt          *time.Time              `json:"expiresAt,omitempty"`
	IsBurnAfterReading bool                    `json:"isBurnAfterReading"`
}

// APICreateSecretRequest represents a request to create a secret
type APICreateSecretRequest struct {
	EncryptedContent models.EncryptedContent `json:"encryptedContent" binding:"required"`
	CustomName       string                  `json:"customName,omitempty"`
	ExpiresIn        string                  `json:"expiresIn,omitempty"` // one of expiryOptions; ignored for burn-after-reading
	MaxViews         *int                    `json:"maxViews,omitempty"`
	CaptchaToken     string                  `json:"captchaToken"`
}

// APIViewSecretRequest represents a request to view a secret
type APIViewSecretRequest struct {
	CaptchaToken string `json:"captchaToken"`
}

// captchaOK checks the captcha when it is enabled. On failure it writes the response and returns false.
func (h *SecretAPIHandler) captchaOK(c *gin.Context, token string) bool {
	if !h.config.Security.EnableCaptcha {
		return true
	}
	result, err := h.captchaClient.Verify(token, c.ClientIP())
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to verify captcha"})
		return false
	}
	if !result.Success {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid captcha"})
		return false
	}
	return true
}

// CreateSecret handles the creation of a new secret
func (h *SecretAPIHandler) CreateSecret(c *gin.Context) {
	var req APICreateSecretRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request format"})
		return
	}

	// Check encrypted content size
	encryptedSize := len(req.EncryptedContent.Encrypted) + len(req.EncryptedContent.Salt) + len(req.EncryptedContent.IV)
	if encryptedSize > h.config.Secrets.MaxSizeBytes {
		c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("Secret size exceeds maximum allowed size of %d bytes", h.config.Secrets.MaxSizeBytes)})
		return
	}

	// Validate custom name if provided
	if err := models.ValidateCustomName(req.CustomName); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	secret := &models.Secret{
		ID:                 uuid.New(),
		CustomName:         req.CustomName,
		CreatedAt:          time.Now(),
		IsBurnAfterReading: req.MaxViews != nil && *req.MaxViews == 1,
	}

	// Burn-after-reading secrets have no expiry time; models.MaxLifetime still caps them
	if !secret.IsBurnAfterReading {
		expiresIn := req.ExpiresIn
		if expiresIn == "" {
			expiresIn = defaultExpiry
		}
		duration, ok := expiryOptions[expiresIn]
		if !ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid expiry time. Allowed values are: 10m, 30m, 1h, 24h, 7d"})
			return
		}
		expiresAt := secret.CreatedAt.Add(duration)
		secret.ExpiresAt = &expiresAt
	}

	if !h.captchaOK(c, req.CaptchaToken) {
		return
	}

	// Combine all client-side encrypted data into a single string
	combinedData := fmt.Sprintf("%s.%s.%s",
		req.EncryptedContent.Encrypted,
		req.EncryptedContent.Salt,
		req.EncryptedContent.IV,
	)

	// Server-side encryption of the combined data
	if h.config.Security.ServerSideEncryption {
		encryptedData, err := h.encryptor.Encrypt([]byte(combinedData), "")
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to encrypt data"})
			return
		}
		secret.EncryptedData = []byte(encryption.EncodeToString(encryptedData))
	} else {
		secret.EncryptedData = []byte(combinedData)
	}

	// Store the secret
	if err := h.fileStore.Store(secret); err != nil {
		if strings.Contains(err.Error(), "already taken") {
			c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to store secret"})
		return
	}

	c.JSON(http.StatusOK, APISecretResponse{ID: secret.ID.String()})
}

func (h *SecretAPIHandler) decryptAndPrepareSecret(secret *models.Secret) (*APISecretContentResponse, error) {
	var combinedData string

	if h.config.Security.ServerSideEncryption {
		// Decode the base64-encoded encrypted data
		encryptedBytes, err := encryption.DecodeString(string(secret.EncryptedData))
		if err != nil {
			return nil, fmt.Errorf("failed to decode encrypted data: %w", err)
		}

		// Decrypt using server key
		decryptedBytes, err := h.encryptor.Decrypt(encryptedBytes, "")
		if err != nil {
			return nil, fmt.Errorf("failed to decrypt server-side encryption: %w", err)
		}
		combinedData = string(decryptedBytes)
	} else {
		combinedData = string(secret.EncryptedData)
	}

	// Split the combined data into its components
	parts := strings.Split(combinedData, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("invalid data format")
	}

	return &APISecretContentResponse{
		EncryptedContent: models.EncryptedContent{
			Encrypted: parts[0],
			Salt:      parts[1],
			IV:        parts[2],
		},
		ExpiresAt:          secret.ExpiresAt,
		IsBurnAfterReading: secret.IsBurnAfterReading,
	}, nil
}

// serveSecret sends a found secret back, deleting it if it expired or is burn-after-reading.
func (h *SecretAPIHandler) serveSecret(c *gin.Context, secret *models.Secret) {
	id := secret.ID.String()

	if secret.IsExpired() {
		if _, err := h.fileStore.Delete(id); err != nil {
			logger.Error("Failed to delete expired secret", map[string]interface{}{
				"error": err.Error(),
				"id":    id,
			})
		}
		c.JSON(http.StatusGone, gin.H{"error": "Secret has expired"})
		return
	}

	response, err := h.decryptAndPrepareSecret(secret)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if secret.IsBurnAfterReading {
		deleted, err := h.fileStore.Delete(id)
		if err != nil {
			// Returning it anyway would leave a one-time secret readable again
			logger.Error("Failed to delete burn-after-reading secret", map[string]interface{}{
				"error": err.Error(),
				"id":    id,
			})
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get secret"})
			return
		}
		if !deleted {
			// Another request read and deleted it first
			c.JSON(http.StatusNotFound, gin.H{"error": "Secret not found"})
			return
		}
	}

	c.JSON(http.StatusOK, response)
}

// GetSecret retrieves a secret by ID
func (h *SecretAPIHandler) GetSecret(c *gin.Context) {
	id := c.Param("id")
	if id == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Missing secret ID"})
		return
	}

	// Validate UUID format
	if !uuidPattern.MatchString(strings.ToLower(id)) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid secret ID format"})
		return
	}

	var req APIViewSecretRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request"})
		return
	}

	if !h.captchaOK(c, req.CaptchaToken) {
		return
	}

	secret, err := h.fileStore.Get(strings.ToLower(id))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get secret"})
		return
	}
	if secret == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Secret not found"})
		return
	}

	h.serveSecret(c, secret)
}

// GetSecretByName retrieves a secret by custom name
func (h *SecretAPIHandler) GetSecretByName(c *gin.Context) {
	name := c.Param("name")
	if name == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Missing secret name"})
		return
	}

	// No minimum length here, so secrets named before the minimum existed can still be opened
	if !models.CustomNameRegex.MatchString(name) || len(name) > models.MaxCustomNameLength {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Secret name can only contain letters and numbers (A-Z, a-z, 0-9)"})
		return
	}

	var req APIViewSecretRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request"})
		return
	}

	if !h.captchaOK(c, req.CaptchaToken) {
		return
	}

	secret, err := h.fileStore.GetByCustomName(name)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get secret"})
		return
	}
	if secret == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Secret not found"})
		return
	}

	h.serveSecret(c, secret)
}
