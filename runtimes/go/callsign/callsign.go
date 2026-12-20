// Package callsign carries Callsign error codes on Go errors.
//
// `callsign generate` rewrites
//
//	return nil, errors.New("order not found")
//
// as
//
//	return nil, callsign.Identify(errors.New("order not found"), "APP-8F29C2A1")
//
// Identify returns an error that wraps the original: Error(), %v, %+v, errors.Is, errors.As and
// errors.Unwrap all behave as they did before, and the code can be read back anywhere with
// FindErrorCode, even after the error is wrapped again with fmt.Errorf("...: %w", err).
//
// The package has no dependencies and none of its functions panic.
package callsign

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"time"
)

// CodeAttribute is the one name the code goes under in logs, spans, tags and event properties.
const CodeAttribute = "callsign.code"

// ProblemContentType is the content type of an RFC 9457 problem details response.
const ProblemContentType = "application/problem+json"

// identified is the error Identify returns: the original error and its code.
type identified struct {
	err  error
	code string
}

func (e *identified) Error() string { return e.err.Error() }

// Unwrap returns the original error, so errors.Is and errors.As see through the code.
func (e *identified) Unwrap() error { return e.err }

// Format prints exactly what the original error prints, including %+v stack traces from
// packages such as github.com/pkg/errors.
func (e *identified) Format(s fmt.State, verb rune) {
	if f, ok := e.err.(fmt.Formatter); ok {
		f.Format(s, verb)
		return
	}
	fmt.Fprintf(s, fmt.FormatString(s, verb), e.err)
}

// Identify attaches a Callsign code to err. It returns nil for a nil error, and err unchanged
// when code is empty or err already carries a code directly (the first code wins).
func Identify(err error, code string) error {
	if err == nil || code == "" {
		return err
	}
	if _, ok := GetErrorCode(err); ok {
		return err
	}
	return &identified{err: err, code: code}
}

// GetErrorCode returns the code attached directly to err by Identify. It never invents one.
func GetErrorCode(err error) (string, bool) {
	if e, ok := err.(*identified); ok && e != nil && e.code != "" {
		return e.code, true
	}
	return "", false
}

// FindErrorCode returns the first code found in err's chain: err itself, then what it wraps
// (Unwrap() error and Unwrap() []error, as errors.Is walks them), up to maxDepth levels deep,
// stopping immediately on cycles and safely handling non-comparable error types.
func FindErrorCode(err error) (string, bool) {
	return find(err, 0, make(map[any]struct{}))
}

const maxDepth = 10

type refKey struct {
	typ reflect.Type
	ptr uintptr
}

func visitedKey(err error) (any, bool) {
	v := reflect.ValueOf(err)
	if !v.IsValid() {
		return nil, false
	}
	if v.Comparable() {
		return err, true
	}
	switch v.Kind() {
	case reflect.Map, reflect.Chan, reflect.Func, reflect.UnsafePointer:
		return refKey{typ: v.Type(), ptr: v.Pointer()}, true
	case reflect.Slice:
		if v.Len() > 0 {
			return refKey{typ: v.Type(), ptr: v.Pointer()}, true
		}
	}
	return nil, false
}

func find(err error, depth int, seen map[any]struct{}) (code string, ok bool) {
	defer func() {
		if recover() != nil {
			code, ok = "", false
		}
	}()
	if err == nil || depth > maxDepth {
		return "", false
	}
	if key, trackable := visitedKey(err); trackable {
		if _, visited := seen[key]; visited {
			return "", false
		}
		seen[key] = struct{}{}
	}
	if c, ok := GetErrorCode(err); ok {
		return c, true
	}
	switch u := err.(type) {
	case interface{ Unwrap() error }:
		return find(u.Unwrap(), depth+1, seen)
	case interface{ Unwrap() []error }:
		for _, inner := range u.Unwrap() {
			if c, ok := find(inner, depth+1, seen); ok {
				return c, true
			}
		}
	}
	return "", false
}

// IsIdentified reports whether err carries a code directly.
func IsIdentified(err error) bool {
	_, ok := GetErrorCode(err)
	return ok
}

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// CreateIncidentID returns an id for one occurrence of an error: 10 time characters and 10
// random characters of Crockford base32, so ids sort by time.
func CreateIncidentID() string { return incidentID(time.Now()) }

func incidentID(now time.Time) string {
	var out [20]byte
	t := now.UnixMilli()
	if t < 0 {
		t = 0
	}
	for i := 9; i >= 0; i-- {
		out[i] = crockford[t%32]
		t /= 32
	}
	var random [10]byte
	if _, err := rand.Read(random[:]); err != nil {
		// crypto/rand does not fail on supported platforms; fall back to the clock if it does.
		for i := range random {
			random[i] = byte(now.UnixNano() >> (i * 5))
		}
	}
	for i, b := range random {
		out[10+i] = crockford[b%32]
	}
	return string(out[:])
}

// Problem is an RFC 9457 problem details body that is safe to send to a client: it never
// contains the error's message or stack.
type Problem struct {
	Type       string `json:"type"`
	Title      string `json:"title"`
	Status     int    `json:"status"`
	Detail     string `json:"detail,omitempty"`
	Instance   string `json:"instance,omitempty"`
	Code       string `json:"code,omitempty"`
	IncidentID string `json:"incidentId,omitempty"`
}

// ProblemDetails builds the problem details for err with an HTTP status (500 when the status is
// not between 400 and 599) and a new incident id. Code is set only when err has one.
func ProblemDetails(err error, status int) Problem {
	if status < 400 || status > 599 {
		status = http.StatusInternalServerError
	}
	title := http.StatusText(status)
	if title == "" {
		title = "Error"
	}
	p := Problem{Type: "about:blank", Title: title, Status: status, IncidentID: CreateIncidentID()}
	if code, ok := FindErrorCode(err); ok {
		p.Code = code
	}
	return p
}

// WriteProblem writes err as an application/problem+json response with the given status.
// It returns the problem it wrote, so the caller can log the incident id.
func WriteProblem(w http.ResponseWriter, err error, status int) Problem {
	p := ProblemDetails(err, status)
	h := w.Header()
	h.Set("Content-Type", ProblemContentType)
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
	return p
}

// Attributes returns {"callsign.code": code} for a log record, span or event, or an empty map
// when err has no code. With log/slog: logger.Error("failed", "callsign.code", code), or
// slog.Any(...) over this map.
func Attributes(err error) map[string]string {
	if code, ok := FindErrorCode(err); ok {
		return map[string]string{CodeAttribute: code}
	}
	return map[string]string{}
}
