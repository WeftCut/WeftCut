package main

// `weftcut inbox`: asks the app's inbox whether a tack is new for the caller
// (ADR 0193). An agent host's hook runs it, or a script of the user's own. The
// caller shapes the exit code and both streams, so this file knows no host.
// The flags are a contract with every hook written against them; what is sent
// to the app is not, and ships with the app that wrote this binary.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	// exitUsage is not 2: Claude Code reads a hook's exit 2 as "block" and
	// wakes the session on it, so a mistyped hook would wake it every time.
	exitUsage = 64
	// A host that kills its hooks sooner sets its own limit; one that never
	// does must not keep a process for good.
	defaultMaxWait = 50 * time.Minute
	// How often --wait looks for an app that is not running.
	inboxRetry = time.Second
)

const inboxHelp = `usage:
  weftcut inbox --check | --wait [--all] [--key K] [--hook-stdin]
      [--unread-exit N] [--unread-stdout T] [--unread-stderr T]
      [--none-exit N]   [--none-stdout T]   [--none-stderr T]
      [--max-wait DURATION]
  weftcut inbox test

--check answers at once. --wait blocks until something is new; one wait per
listener, and a newer one replaces the older. A template T may hold {text},
{text_json} ({text} escaped for a JSON string, without the quotes) and
{count}; one starting with @ is read from that file. The text says that
something is new, never what: the tacks read gives that. Each message is
announced once per listener. --hook-stdin reads the host's hook JSON from
stdin and takes the session id from it. --all listens as the user instead of
as an agent session: every new message, for a script of your own.
`

type inboxRequest struct {
	Op       string   `json:"op"`
	Key      string   `json:"key,omitempty"`
	Session  string   `json:"session,omitempty"`
	Chain    []string `json:"chain,omitempty"`
	All      bool     `json:"all,omitempty"`
	MaxWait  int64    `json:"max_wait_ms,omitempty"`
	Listener string   `json:"listener,omitempty"`
	Top      int64    `json:"top,omitempty"`
	Test     int64    `json:"test,omitempty"`
}

type inboxAnswer struct {
	New      int    `json:"new"`
	Kind     string `json:"kind"`
	Listener string `json:"listener"`
	Top      int64  `json:"top"`
	Test     int64  `json:"test"`
	Replaced bool   `json:"replaced"`
}

// inboxEnv is what the command touches outside itself.
type inboxEnv struct {
	userData       string
	stdin          io.Reader
	stdout, stderr io.Writer
	chain          func() []string
	retry          time.Duration
}

func processInboxEnv(h host) inboxEnv {
	return inboxEnv{userData: resolveUserDataDir(h), stdin: os.Stdin, stdout: os.Stdout, stderr: os.Stderr, chain: ancestry, retry: inboxRetry}
}

var errNoApp = errors.New("the app is not running")

// hostProcessHeader carries the stdio server's parent on its initialize
// request. The name is shared with the app (`main/mcp/inbox.ts`).
const hostProcessHeader = "X-WeftCut-Host-Process"

// ask sends one request. The rendezvous file is read at every call, so an
// app that came back on another port, or a rotated token, is found again.
func (e inboxEnv) ask(ctx context.Context, in inboxRequest) (inboxAnswer, error) {
	var out inboxAnswer
	a := readAuth(e.userData)
	if a == nil {
		return out, errNoApp
	}
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.inboxEndpoint(), bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("Authorization", "Bearer "+a.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := newHTTPClient().Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, fmt.Errorf("%w: HTTP %d", errNoApp, resp.StatusCode)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return out, err
	}
	return out, json.Unmarshal(raw, &out)
}

// outcome is what the caller asked the command to do in one of its two cases.
type outcome struct {
	exit           int
	stdout, stderr string
}

func (e inboxEnv) emit(o outcome, count int, text string) int {
	quoted, _ := json.Marshal(text)
	r := strings.NewReplacer("{text}", text, "{text_json}", string(quoted[1:len(quoted)-1]), "{count}", strconv.Itoa(count))
	if t := template(o.stdout); t != "" {
		fmt.Fprintln(e.stdout, r.Replace(t))
	}
	if t := template(o.stderr); t != "" {
		fmt.Fprintln(e.stderr, r.Replace(t))
	}
	return o.exit
}

// template is t, or the contents of the file f when t is "@f": the hook's
// command line then holds no JSON, whatever shell the host passes it through
// (Codex uses PowerShell on Windows, agy uses cmd).
func template(t string) string {
	if !strings.HasPrefix(t, "@") {
		return t
	}
	b, err := os.ReadFile(t[1:])
	if err != nil {
		return ""
	}
	return strings.TrimRight(string(b), "\r\n")
}

// The names hosts give the session id in a hook's stdin: Claude Code and
// Codex, agy, and the camel-case form others use.
var hookSessionKeys = []string{"session_id", "conversationId", "sessionId"}

func hookSession(stdin io.Reader) string {
	var in map[string]any
	if json.NewDecoder(stdin).Decode(&in) != nil {
		return ""
	}
	for _, k := range hookSessionKeys {
		if v, ok := in[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
}

func nudgeText(a inboxAnswer) string {
	if a.Kind == "test" {
		return "WeftCut test nudge: the hook works."
	}
	return fmt.Sprintf("WeftCut: the user wrote %d new tack message(s). Read them: read_project with view tacks, on the weftcut MCP server.", a.New)
}

func inboxCmd(args []string, e inboxEnv) int {
	if len(args) > 0 && args[0] == "test" {
		if _, err := e.ask(context.Background(), inboxRequest{Op: "test", Chain: e.chain()}); err != nil {
			fmt.Fprintln(e.stdout, "WeftCut is not running.")
			return 1
		}
		fmt.Fprintln(e.stdout, "Test nudge sent. A hook that works announces it once.")
		return 0
	}
	fs := flag.NewFlagSet("inbox", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	check := fs.Bool("check", false, "")
	wait := fs.Bool("wait", false, "")
	all := fs.Bool("all", false, "")
	key := fs.String("key", "", "")
	hookStdin := fs.Bool("hook-stdin", false, "")
	maxWait := fs.Duration("max-wait", defaultMaxWait, "")
	var unread, none outcome
	fs.IntVar(&unread.exit, "unread-exit", 0, "")
	fs.StringVar(&unread.stdout, "unread-stdout", "", "")
	fs.StringVar(&unread.stderr, "unread-stderr", "", "")
	fs.IntVar(&none.exit, "none-exit", 0, "")
	fs.StringVar(&none.stdout, "none-stdout", "", "")
	fs.StringVar(&none.stderr, "none-stderr", "", "")
	if err := fs.Parse(args); errors.Is(err, flag.ErrHelp) {
		fmt.Fprint(e.stdout, inboxHelp)
		return 0
	} else if err != nil || *check == *wait || fs.NArg() > 0 {
		fmt.Fprint(e.stderr, inboxHelp)
		return exitUsage
	}
	req := inboxRequest{Key: *key, All: *all, Chain: e.chain()}
	if *hookStdin {
		req.Session = hookSession(e.stdin)
	}

	// The nudge is printed, then acknowledged: until the app hears that, it
	// hands the same nudge out again, so a command killed in between loses
	// nothing.
	deliver := func(a inboxAnswer) int {
		code := e.emit(unread, a.New, nudgeText(a))
		_, _ = e.ask(context.Background(), inboxRequest{Op: "ack", Listener: a.Listener, Top: a.Top, Test: a.Test})
		return code
	}

	if *check {
		req.Op = "check"
		a, err := e.ask(context.Background(), req)
		if err != nil || a.New == 0 {
			return e.emit(none, 0, "")
		}
		return deliver(a)
	}

	// An app that is not running, or goes away mid-wait, is waited for: the
	// user may start it later, and it may come back on another port.
	deadline := time.Now().Add(*maxWait)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return e.emit(none, 0, "")
		}
		req.Op, req.MaxWait = "wait", left.Milliseconds()
		ctx, cancel := context.WithDeadline(context.Background(), deadline)
		a, err := e.ask(ctx, req)
		cancel()
		switch {
		case err != nil:
			time.Sleep(min(e.retry, time.Until(deadline)))
		case a.Replaced:
			return e.emit(none, 0, "")
		case a.New > 0:
			return deliver(a)
		}
	}
}
