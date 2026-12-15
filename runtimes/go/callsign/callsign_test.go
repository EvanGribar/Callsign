package callsign

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"
)

const code = "APP-8F29C2A1"

type notFound struct{ id string }

func (e *notFound) Error() string { return "not found: " + e.id }

func TestIdentifyKeepsBehavior(t *testing.T) {
	base := errors.New("boom")
	err := Identify(base, code)
	if err.Error() != "boom" || fmt.Sprintf("%v", err) != "boom" || fmt.Sprintf("%s", err) != "boom" {
		t.Fatalf("message changed: %q", err.Error())
	}
	if !errors.Is(err, base) {
		t.Fatal("errors.Is lost the original")
	}
	if got, ok := GetErrorCode(err); !ok || got != code {
		t.Fatalf("GetErrorCode = %q, %v", got, ok)
	}
}

func TestErrorsAsAndWrapping(t *testing.T) {
	err := Identify(fmt.Errorf("load: %w", &notFound{"7"}), code)
	var nf *notFound
	if !errors.As(err, &nf) || nf.id != "7" {
		t.Fatal("errors.As does not see through Identify")
	}
	wrapped := fmt.Errorf("handler: %w", err)
	if _, ok := GetErrorCode(wrapped); ok {
		t.Fatal("GetErrorCode must only read the error itself")
	}
	if got, ok := FindErrorCode(wrapped); !ok || got != code {
		t.Fatalf("FindErrorCode = %q, %v", got, ok)
	}
	if errors.Is(wrapped, fs.ErrNotExist) {
		t.Fatal("errors.Is must not match an unrelated error")
	}
	var pe *fs.PathError
	if errors.As(Identify(&fs.PathError{Op: "open", Path: "x", Err: fs.ErrNotExist}, code), &pe) && !errors.Is(pe, fs.ErrNotExist) {
		t.Fatal("errors.Is through a wrapped PathError")
	}
}

func TestJoinedErrors(t *testing.T) {
	joined := errors.Join(errors.New("a"), Identify(errors.New("b"), code))
	if got, ok := FindErrorCode(joined); !ok || got != code {
		t.Fatalf("FindErrorCode(joined) = %q, %v", got, ok)
	}
}

func TestFirstCodeWinsAndNil(t *testing.T) {
	err := Identify(Identify(errors.New("x"), code), "APP-00000000")
	if got, _ := GetErrorCode(err); got != code {
		t.Fatalf("first code lost: %q", got)
	}
	if Identify(nil, code) != nil {
		t.Fatal("Identify(nil) must be nil")
	}
	if _, ok := FindErrorCode(nil); ok {
		t.Fatal("nil has no code")
	}
	if _, ok := FindErrorCode(errors.New("plain")); ok {
		t.Fatal("an unregistered error has no code")
	}
}

type selfLoop struct{}

func (e *selfLoop) Error() string { return "loop" }
func (e *selfLoop) Unwrap() error { return e }

type panicky struct{}

func (panicky) Error() string { return "p" }
func (panicky) Unwrap() error { panic("no") }

func TestFindNeverLoopsOrPanics(t *testing.T) {
	if _, ok := FindErrorCode(&selfLoop{}); ok {
		t.Fatal("loop has no code")
	}
	if _, ok := FindErrorCode(panicky{}); ok {
		t.Fatal("panicking Unwrap has no code")
	}
}

func TestIncidentID(t *testing.T) {
	re := regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{20}$`)
	id := CreateIncidentID()
	if !re.MatchString(id) {
		t.Fatalf("bad incident id %q", id)
	}
	if a, b := incidentID(time.UnixMilli(1)), incidentID(time.UnixMilli(1_000_000_000_000)); a >= b {
		t.Fatal("incident ids must sort by time")
	}
}

func TestProblem(t *testing.T) {
	err := Identify(errors.New("secret detail"), code)
	rec := httptest.NewRecorder()
	p := WriteProblem(rec, err, 404)
	if rec.Code != 404 || rec.Header().Get("Content-Type") != ProblemContentType {
		t.Fatalf("status %d, type %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	body := rec.Body.String()
	if strings.Contains(body, "secret") {
		t.Fatal("the message must never reach the client")
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	if got["code"] != code || got["title"] != "Not Found" || got["incidentId"] != p.IncidentID {
		t.Fatalf("body %s", body)
	}
	plain := ProblemDetails(errors.New("x"), 999)
	if plain.Status != 500 || plain.Code != "" {
		t.Fatalf("plain %+v", plain)
	}
	if b, _ := json.Marshal(plain); strings.Contains(string(b), `"code"`) {
		t.Fatal("no code member without a code")
	}
}

func TestAttributes(t *testing.T) {
	if a := Attributes(Identify(errors.New("x"), code)); a[CodeAttribute] != code {
		t.Fatalf("attributes %v", a)
	}
	if len(Attributes(errors.New("x"))) != 0 {
		t.Fatal("no attributes without a code")
	}
}
