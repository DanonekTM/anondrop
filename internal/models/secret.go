package models

import (
	"fmt"
	"regexp"
	"time"

	"github.com/google/uuid"
)

const (
	// Short names are guessable, and a guess hands out the ciphertext (and burns one-time secrets).
	MinCustomNameLength = 10
	MaxCustomNameLength = 32
	// MaxLifetime caps every secret, including burn-after-reading secrets nobody ever opens.
	MaxLifetime = 7 * 24 * time.Hour
)

// CustomNameRegex defines the allowed characters for custom names (alphanumeric only)
var CustomNameRegex = regexp.MustCompile("^[a-zA-Z0-9]+$")

// ValidateCustomName checks a custom name chosen for a new secret
func ValidateCustomName(name string) error {
	if name == "" {
		return nil // Empty name is valid (optional field)
	}

	if !CustomNameRegex.MatchString(name) {
		return fmt.Errorf("custom name can only contain letters and numbers (A-Z, a-z, 0-9)")
	}

	if len(name) < MinCustomNameLength || len(name) > MaxCustomNameLength {
		return fmt.Errorf("custom name must be %d to %d characters long", MinCustomNameLength, MaxCustomNameLength)
	}

	return nil
}

type Secret struct {
	ID                 uuid.UUID  `json:"id"`
	CustomName         string     `json:"custom_name,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
	ExpiresAt          *time.Time `json:"expires_at,omitempty"`
	IsBurnAfterReading bool       `json:"is_burn_after_reading"`
	EncryptedData      []byte     `json:"encrypted_data"` // Server-encrypted data
}

type EncryptedContent struct {
	Encrypted string `json:"encrypted" binding:"required"`
	Salt      string `json:"salt" binding:"required"`
	IV        string `json:"iv" binding:"required"`
}

func (s *Secret) IsExpired() bool {
	now := time.Now()
	if s.ExpiresAt != nil && now.After(*s.ExpiresAt) {
		return true
	}
	return now.Sub(s.CreatedAt) > MaxLifetime
}
