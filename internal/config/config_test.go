package config

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestEnvOverridesConfigFile(t *testing.T) {
	dir := t.TempDir()
	yaml := "server:\n  host: localhost\n  port: 8081\n  trusted_proxies:\n    - 127.0.0.1\nredis:\n  host: localhost\nsecrets:\n  storage_path: data\n"
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(yaml), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SERVER_HOST", "0.0.0.0")
	t.Setenv("REDIS_HOST", "redis")
	t.Setenv("SERVER_TRUSTED_PROXIES", "172.28.0.0/16,10.0.0.1")

	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Server.Host != "0.0.0.0" || cfg.Redis.Host != "redis" || cfg.Server.Port != 8081 {
		t.Errorf("env overrides not applied: %+v %+v", cfg.Server, cfg.Redis)
	}
	if want := []string{"172.28.0.0/16", "10.0.0.1"}; !reflect.DeepEqual(cfg.Server.TrustedProxies, want) {
		t.Errorf("trusted proxies = %q, want %q", cfg.Server.TrustedProxies, want)
	}
}

func TestTrustedProxiesDefaultToLocalhost(t *testing.T) {
	dir := t.TempDir()
	yaml := "server:\n  port: 8081\nsecrets:\n  storage_path: data\n"
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(yaml), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"127.0.0.1", "::1"}; !reflect.DeepEqual(cfg.Server.TrustedProxies, want) {
		t.Errorf("trusted proxies = %q, want %q", cfg.Server.TrustedProxies, want)
	}
}

func TestChatDefaultsWhenMissing(t *testing.T) {
	dir := t.TempDir()
	yaml := "server:\n  port: 8081\nsecrets:\n  storage_path: data\n"
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(yaml), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Chat.IdleTimeoutMinutes != 30 || cfg.Chat.SeatHoldSeconds != 120 || cfg.Chat.MaxRooms != 1000 {
		t.Errorf("chat defaults = %+v", cfg.Chat)
	}
}
