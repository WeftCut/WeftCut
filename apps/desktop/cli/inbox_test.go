package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeInbox is an app that answers /inbox from a script and records what it
// was asked.
type fakeInbox struct {
	mu     sync.Mutex
	asked  []inboxRequest
	answer func(inboxRequest) inboxAnswer
	server *httptest.Server
}

func newFakeInbox(t *testing.T, answer func(inboxRequest) inboxAnswer) *fakeInbox {
	f := &fakeInbox{answer: answer}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/inbox" || r.Header.Get("Authorization") != "Bearer secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var in inboxRequest
		_ = json.NewDecoder(r.Body).Decode(&in)
		f.mu.Lock()
		f.asked = append(f.asked, in)
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(f.answer(in))
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeInbox) ops() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.asked {
		out = append(out, r.Op)
	}
	return out
}

// writeAuth points the profile in dir at the app behind rawURL.
func writeAuth(t *testing.T, dir, rawURL string) {
	u, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(u.Port())
	data, _ := json.Marshal(map[string]any{"token": "secret", "port": port})
	if err := os.WriteFile(filepath.Join(dir, authFileName), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

type inboxRun struct {
	code           int
	stdout, stderr string
}

func runInbox(dir, stdin string, args ...string) inboxRun {
	var out, errOut bytes.Buffer
	e := inboxEnv{userData: dir, stdin: strings.NewReader(stdin), stdout: &out, stderr: &errOut,
		chain: func() []string { return []string{"30:c", "20:b", "10:a"} }, retry: 5 * time.Millisecond}
	code := inboxCmd(args, e)
	return inboxRun{code, out.String(), errOut.String()}
}

func TestACheckWithSomethingNewPrintsTheCallersTemplateThenAcknowledges(t *testing.T) {
	app := newFakeInbox(t, func(r inboxRequest) inboxAnswer {
		if r.Op == "check" {
			return inboxAnswer{New: 2, Kind: "tack", Listener: "session:s1", Top: 9}
		}
		return inboxAnswer{}
	})
	dir := t.TempDir()
	writeAuth(t, dir, app.server.URL)
	got := runInbox(dir, `{"session_id":"s1"}`, "--check", "--hook-stdin",
		"--unread-exit", "2", "--unread-stderr", "{count}: {text}", "--unread-stdout", `{"msg":"{text_json}"}`)
	if got.code != 2 {
		t.Errorf("exit %d, want the caller's 2", got.code)
	}
	if !strings.HasPrefix(got.stderr, "2: WeftCut: the user wrote 2 new tack message(s).") {
		t.Errorf("stderr %q", got.stderr)
	}
	var parsed struct{ Msg string }
	if json.Unmarshal([]byte(got.stdout), &parsed) != nil || !strings.HasPrefix(parsed.Msg, "WeftCut:") {
		t.Errorf("stdout is not the JSON the template asked for: %q", got.stdout)
	}
	if ops := app.ops(); len(ops) != 2 || ops[0] != "check" || ops[1] != "ack" {
		t.Fatalf("asked %v, want a check then its ack", ops)
	}
	check, ack := app.asked[0], app.asked[1]
	if check.Session != "s1" || len(check.Chain) != 3 {
		t.Errorf("the check carried session %q and chain %v", check.Session, check.Chain)
	}
	if ack.Listener != "session:s1" || ack.Top != 9 {
		t.Errorf("the ack named %q up to %d, want what the answer gave", ack.Listener, ack.Top)
	}
}

func TestNothingNewIsTheNoneOutcomeAndNoAck(t *testing.T) {
	app := newFakeInbox(t, func(inboxRequest) inboxAnswer { return inboxAnswer{} })
	dir := t.TempDir()
	writeAuth(t, dir, app.server.URL)
	got := runInbox(dir, "", "--check", "--none-exit", "3", "--none-stdout", "quiet", "--unread-stdout", "{text}")
	if got.code != 3 || got.stdout != "quiet\n" {
		t.Errorf("got exit %d stdout %q", got.code, got.stdout)
	}
	if ops := app.ops(); len(ops) != 1 {
		t.Errorf("asked %v, want the check alone", ops)
	}
}

func TestACheckWithNoAppIsSilent(t *testing.T) {
	got := runInbox(t.TempDir(), "", "--check", "--unread-stdout", "{text}", "--none-exit", "0")
	if got.code != 0 || got.stdout != "" || got.stderr != "" {
		t.Errorf("a session that never met the app heard something: %+v", got)
	}
}

func TestAWaitOutlastsAnAppThatIsNotThereYet(t *testing.T) {
	dir := t.TempDir()
	app := newFakeInbox(t, func(r inboxRequest) inboxAnswer {
		if r.Op == "wait" {
			return inboxAnswer{New: 1, Kind: "tack", Listener: "key:k", Top: 1}
		}
		return inboxAnswer{}
	})
	done := make(chan inboxRun, 1)
	go func() { done <- runInbox(dir, "", "--wait", "--key", "k", "--unread-stdout", "woken") }()
	select {
	case got := <-done:
		t.Fatalf("the wait ended with no app: %+v", got)
	case <-time.After(50 * time.Millisecond):
	}
	writeAuth(t, dir, app.server.URL)
	if got := <-done; got.stdout != "woken\n" {
		t.Errorf("stdout %q after the app appeared", got.stdout)
	}
}

func TestAReplacedWaitLeavesQuietly(t *testing.T) {
	app := newFakeInbox(t, func(inboxRequest) inboxAnswer { return inboxAnswer{Replaced: true} })
	dir := t.TempDir()
	writeAuth(t, dir, app.server.URL)
	got := runInbox(dir, "", "--wait", "--unread-stdout", "{text}", "--none-stdout", "none")
	if got.stdout != "none\n" {
		t.Errorf("stdout %q", got.stdout)
	}
	if ops := app.ops(); len(ops) != 1 {
		t.Errorf("asked %v: a replaced wait must not ask again", ops)
	}
}

func TestAWaitGivesUpAtItsLimit(t *testing.T) {
	app := newFakeInbox(t, func(inboxRequest) inboxAnswer { return inboxAnswer{} })
	dir := t.TempDir()
	writeAuth(t, dir, app.server.URL)
	got := runInbox(dir, "", "--wait", "--max-wait", "30ms", "--none-stdout", "none")
	if got.stdout != "none\n" {
		t.Errorf("stdout %q", got.stdout)
	}
}

func TestATemplateStartingWithAtIsReadFromThatFile(t *testing.T) {
	app := newFakeInbox(t, func(inboxRequest) inboxAnswer { return inboxAnswer{New: 1, Kind: "test", Listener: "key:k", Test: 4} })
	dir := t.TempDir()
	writeAuth(t, dir, app.server.URL)
	file := filepath.Join(dir, "unread.json")
	if err := os.WriteFile(file, []byte("{\"systemMessage\":\"{text_json}\"}\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got := runInbox(dir, "", "--check", "--unread-stdout", "@"+file)
	if got.stdout != "{\"systemMessage\":\"WeftCut test nudge: the hook works.\"}\n" {
		t.Errorf("stdout %q", got.stdout)
	}
}

func TestEveryHostsNameForTheSessionIDIsRead(t *testing.T) {
	for _, stdin := range []string{`{"session_id":"x"}`, `{"conversationId":"x"}`, `{"sessionId":"x"}`} {
		if got := hookSession(strings.NewReader(stdin)); got != "x" {
			t.Errorf("%s gave %q", stdin, got)
		}
	}
	if got := hookSession(strings.NewReader("not json")); got != "" {
		t.Errorf("stdin that is not JSON gave %q", got)
	}
}

func TestAMisusedCommandNeverExitsAsABlock(t *testing.T) {
	for _, args := range [][]string{{}, {"--check", "--wait"}, {"--bogus"}, {"--check", "extra"}} {
		got := runInbox(t.TempDir(), "", args...)
		if got.code != exitUsage || got.stdout != "" {
			t.Errorf("%v: exit %d stdout %q", args, got.code, got.stdout)
		}
	}
}

func TestInboxTestSaysWhetherTheAppHeard(t *testing.T) {
	if got := runInbox(t.TempDir(), "", "test"); got.code != 1 {
		t.Errorf("exit %d with no app", got.code)
	}
	app := newFakeInbox(t, func(inboxRequest) inboxAnswer { return inboxAnswer{} })
	dir := t.TempDir()
	writeAuth(t, dir, app.server.URL)
	if got := runInbox(dir, "", "test"); got.code != 0 || app.ops()[0] != "test" {
		t.Errorf("exit %d, asked %v", got.code, app.ops())
	}
}

func TestThisProcessIsFirstInItsOwnAncestry(t *testing.T) {
	chain := ancestry()
	if len(chain) < 2 {
		t.Skip("this OS gives no ancestry")
	}
	if !strings.HasPrefix(chain[0], strconv.Itoa(os.Getpid())+":") {
		t.Errorf("chain starts with %q, not this process", chain[0])
	}
	if !strings.HasPrefix(chain[1], strconv.Itoa(os.Getppid())+":") {
		t.Errorf("second entry %q is not the parent", chain[1])
	}
	if again := ancestry(); again[1] != chain[1] {
		t.Errorf("the parent read twice differs: %q, %q", chain[1], again[1])
	}
}

func TestOnlyTheInitializeRequestSaysWhichProcessTheSessionServes(t *testing.T) {
	if hostProcess() == "" {
		t.Skip("this OS gives no ancestry")
	}
	s := &appSession{endpoint: "http://127.0.0.1:1/mcp", token: "secret"}
	first, err := s.request(context.Background(), http.MethodPost, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := first.Header.Get(hostProcessHeader); got != hostProcess() {
		t.Errorf("the initialize request named %q, want this process's parent %q", got, hostProcess())
	}
	s.id, s.protocol = "session", latestProtocol
	later, err := s.request(context.Background(), http.MethodPost, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := later.Header.Get(hostProcessHeader); got != "" {
		t.Errorf("a later request repeated the host process: %q", got)
	}
}
