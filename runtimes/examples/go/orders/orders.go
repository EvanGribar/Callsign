package orders

import (
	"errors"
	"fmt"
)

// ErrClosed is a sentinel: created once, so it never gets a code of its own.
var ErrClosed = errors.New("store closed")

type Store struct{}

func (s *Store) Load(id int) (string, error) {
	switch id {
	case 1:
		return "", errors.New("order id must be positive")
	case 2:
		return "", fmt.Errorf("order %d not found: %w", id, ErrClosed)
	}
	return "ok", nil
}

func MustLoad(id int) string {
	if id < 0 {
		panic(errors.New("negative order id"))
	}
	return "ok"
}
