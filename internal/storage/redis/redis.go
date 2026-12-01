package redis

import (
	"context"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	rateLimitPrefix = "rate_limit:"
)

type RedisStore struct {
	client *redis.Client
}

func NewRedisStore(host string, port int, password string, username string, db int) (*RedisStore, error) {
	client := redis.NewClient(&redis.Options{
		Addr:     fmt.Sprintf("%s:%d", host, port),
		Password: password,
		Username: username,
		DB:       db,
	})

	// Verify Redis connection is working by sending a PING command
	ctx := context.Background()
	if err := client.Ping(ctx).Err(); err != nil {
		return nil, fmt.Errorf("failed to connect to Redis: %w", err)
	}

	return &RedisStore{
		client: client,
	}, nil
}

// CheckRateLimit counts this request and reports whether it is within both limits.
// Counting first (INCR) and comparing after keeps it correct under concurrent requests.
// SET ... NX EX creates each counter with its TTL only once (INCR keeps it); works on Redis 2.6.12+.
func (s *RedisStore) CheckRateLimit(ctx context.Context, ip string, route string, requestsPerHour, requestsPerMinute int) (bool, error) {
	key := fmt.Sprintf("%s%s:%s", rateLimitPrefix, ip, route)

	pipe := s.client.TxPipeline()
	pipe.SetNX(ctx, key+":hour", 0, time.Hour)
	hourCount := pipe.Incr(ctx, key+":hour")
	pipe.SetNX(ctx, key+":minute", 0, time.Minute)
	minuteCount := pipe.Incr(ctx, key+":minute")
	if _, err := pipe.Exec(ctx); err != nil {
		return false, fmt.Errorf("failed to update rate limit counters: %w", err)
	}

	return hourCount.Val() <= int64(requestsPerHour) && minuteCount.Val() <= int64(requestsPerMinute), nil
}

func (s *RedisStore) Close() error {
	return s.client.Close()
}
