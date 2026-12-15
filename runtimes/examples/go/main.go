package main

import (
	"errors"
	"fmt"

	"github.com/EvanGribar/Callsign/runtimes/go/callsign"
	"example.com/orders/orders"
)

func main() {
	s := &orders.Store{}
	for _, id := range []int{1, 2} {
		_, err := s.Load(id)
		code, _ := callsign.FindErrorCode(fmt.Errorf("request failed: %w", err))
		fmt.Println("CODE", code)
		if id == 2 && !errors.Is(err, orders.ErrClosed) {
			panic("errors.Is no longer sees the wrapped sentinel")
		}
	}
	func() {
		defer func() {
			code, _ := callsign.FindErrorCode(recover().(error))
			fmt.Println("CODE", code)
		}()
		orders.MustLoad(-1)
	}()
}
