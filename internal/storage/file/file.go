package file

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"secrets-share/internal/logger"
	"secrets-share/internal/models"
)

// namesDir holds one small file per custom name, containing the ID of the secret that owns it.
const namesDir = "names"

type FileStore struct {
	basePath     string
	mu           sync.RWMutex
	cleanupStats CleanupStats
}

// CleanupStats represents cleanup operation statistics
type CleanupStats struct {
	LastRun        time.Time
	SecretsCleaned int
	Errors         int
}

// GetCleanupStats returns the current cleanup statistics
func (s *FileStore) GetCleanupStats() CleanupStats {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cleanupStats
}

func NewFileStore(basePath string) (*FileStore, error) {
	// Ensure the base path exists
	if err := os.MkdirAll(filepath.Join(basePath, namesDir), 0750); err != nil {
		return nil, fmt.Errorf("failed to create storage directory: %w", err)
	}

	s := &FileStore{basePath: basePath}
	if err := s.indexExistingNames(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *FileStore) secretPath(id string) string {
	return filepath.Join(s.basePath, id+".json")
}

func (s *FileStore) namePath(name string) string {
	return filepath.Join(s.basePath, namesDir, name)
}

// validName guards against path tricks; handlers already restrict names to letters and digits.
func validName(name string) bool {
	return name != "" && name != "." && name != ".." && filepath.Base(name) == name
}

// secretIDs lists the IDs of all stored secrets.
func (s *FileStore) secretIDs() ([]string, error) {
	entries, err := os.ReadDir(s.basePath)
	if err != nil {
		return nil, fmt.Errorf("failed to read storage directory: %w", err)
	}
	var ids []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			ids = append(ids, strings.TrimSuffix(e.Name(), ".json"))
		}
	}
	return ids, nil
}

// readSecret returns nil, nil when the file does not exist.
func readSecret(path string) (*models.Secret, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("failed to read secret file: %w", err)
	}

	var secret models.Secret
	if err := json.Unmarshal(data, &secret); err != nil {
		return nil, fmt.Errorf("failed to unmarshal secret: %w", err)
	}
	return &secret, nil
}

// indexExistingNames adds name index entries for secrets saved before the index existed.
func (s *FileStore) indexExistingNames() error {
	ids, err := s.secretIDs()
	if err != nil {
		return err
	}
	for _, id := range ids {
		secret, err := readSecret(s.secretPath(id))
		if err != nil || secret == nil || !validName(secret.CustomName) {
			continue
		}
		if _, err := os.Stat(s.namePath(secret.CustomName)); os.IsNotExist(err) {
			if err := os.WriteFile(s.namePath(secret.CustomName), []byte(id), 0600); err != nil {
				return fmt.Errorf("failed to index custom name: %w", err)
			}
		}
	}
	return nil
}

func (s *FileStore) Store(secret *models.Secret) error {
	if secret.CustomName != "" && !validName(secret.CustomName) {
		return fmt.Errorf("invalid custom name %q", secret.CustomName)
	}

	data, err := json.Marshal(secret)
	if err != nil {
		return fmt.Errorf("failed to marshal secret: %w", err)
	}

	id := secret.ID.String()

	// One lock covers the name check and both writes, so two requests can't claim the same name.
	s.mu.Lock()
	defer s.mu.Unlock()

	if secret.CustomName != "" {
		if err := s.claimName(secret.CustomName, id); err != nil {
			return err
		}
	}

	if err := os.WriteFile(s.secretPath(id), data, 0600); err != nil {
		return fmt.Errorf("failed to write secret file: %w", err)
	}

	return nil
}

// claimName points a custom name at a secret. The caller must hold s.mu.
func (s *FileStore) claimName(name, id string) error {
	owner, err := os.ReadFile(s.namePath(name))
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("failed to check custom name: %w", err)
	}
	if err == nil && string(owner) != id {
		// An index entry whose secret is gone is stale and can be taken over.
		if _, statErr := os.Stat(s.secretPath(string(owner))); statErr == nil {
			return fmt.Errorf("custom name %q is already taken", name)
		}
	}
	if err := os.WriteFile(s.namePath(name), []byte(id), 0600); err != nil {
		return fmt.Errorf("failed to save custom name: %w", err)
	}
	return nil
}

func (s *FileStore) Get(id string) (*models.Secret, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return readSecret(s.secretPath(id))
}

func (s *FileStore) GetByCustomName(name string) (*models.Secret, error) {
	if !validName(name) {
		return nil, nil
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	id, err := os.ReadFile(s.namePath(name))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("failed to read custom name: %w", err)
	}

	secret, err := readSecret(s.secretPath(string(id)))
	if err != nil || secret == nil || secret.CustomName != name {
		return nil, err
	}
	return secret, nil
}

// Delete removes a secret and its custom name. It reports whether the secret was still there,
// so when two requests race for a burn-after-reading secret only one of them wins.
func (s *FileStore) Delete(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deleteLocked(id)
}

func (s *FileStore) deleteLocked(id string) (bool, error) {
	path := s.secretPath(id)
	secret, _ := readSecret(path) // only needed to find the name; a corrupt file is still deleted

	if err := os.Remove(path); err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, fmt.Errorf("failed to delete secret file: %w", err)
	}

	if secret != nil && validName(secret.CustomName) {
		namePath := s.namePath(secret.CustomName)
		if owner, err := os.ReadFile(namePath); err == nil && string(owner) == id {
			os.Remove(namePath) // a leftover entry is harmless: claimName treats it as stale
		}
	}

	return true, nil
}

func (s *FileStore) CleanExpired() error {
	ids, err := s.secretIDs()
	if err != nil {
		return err
	}

	var cleaned, failed int
	for _, id := range ids {
		s.mu.RLock()
		secret, err := readSecret(s.secretPath(id))
		s.mu.RUnlock()
		if err != nil {
			logger.Error("Failed to read secret file", map[string]interface{}{
				"id":    id,
				"error": err.Error(),
			})
			failed++
			continue
		}
		if secret == nil || !secret.IsExpired() {
			continue
		}

		s.mu.Lock()
		_, err = s.deleteLocked(id)
		s.mu.Unlock()
		if err != nil {
			logger.Error("Failed to delete expired secret", map[string]interface{}{
				"id":    id,
				"error": err.Error(),
			})
			failed++
			continue
		}
		cleaned++
	}

	logger.Debug("Cleaned up expired secrets", map[string]interface{}{
		"deleted_count": cleaned,
	})

	s.mu.Lock()
	s.cleanupStats = CleanupStats{LastRun: time.Now(), SecretsCleaned: cleaned, Errors: failed}
	s.mu.Unlock()

	return nil
}
