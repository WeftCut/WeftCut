// PROTOTYPE, throwaway. Answers one question: can an agent configure its own
// host's hook around one host-agnostic command, so a user's tack wakes or
// nudges it, with no per-host table on our side?
//
// The app is simulated by a state file beside the binary
// (PROTOTYPE-wipe-me-state.json). Subcommands:
//
//	say <text>     the user writes a tack message
//	status         print the whole state
//	inbox ...      the hook primitive (--check / --wait, free output templates)
//	mcp            a stdio MCP server: read_tacks, test_wake, wake_status
//
// Linux only (flock). No tests, no polish.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type message struct {
	Seq    int    `json:"seq"`
	Text   string `json:"text"`
	At     string `json:"at"`
	Test   bool   `json:"test,omitempty"`
	SeenAt string `json:"seen_at,omitempty"`
}

type check struct {
	At     string   `json:"at"`
	Mode   string   `json:"mode"`
	Key    string   `json:"key"`
	Cwd    string   `json:"cwd"`
	Result string   `json:"result"`
	Chain  []string `json:"chain,omitempty"`
	Pairs  []string `json:"pairs"`
}

// shim stands in for a running weftcut MCP bridge. Host is its parent, the
// agent process that spawned it, as "pid:name:start".
type shim struct {
	Self   string `json:"self"`
	Host   string `json:"host"`
	Client string `json:"client"`
	At     string `json:"at"`
}

var myChain []string

// mk records a check with the live bridges whose host is one of this
// process's ancestors: the pairing the real command would use.
func mk(s *state, mode, key, cwd, result string) check {
	pairs := []string{}
	for _, sh := range s.Shims {
		if !alive(sh.Self) {
			continue
		}
		for _, a := range myChain {
			if a == sh.Host {
				pairs = append(pairs, sh.Self+" "+sh.Client+" via "+sh.Host)
			}
		}
	}
	return check{now(), mode, key, cwd, result, myChain, pairs}
}

// alive reports whether a "pid:name:start" entry is still that same process.
func alive(entry string) bool {
	f := strings.Split(entry, ":")
	if len(f) < 3 {
		return false
	}
	pid, _ := strconv.Atoi(f[0])
	return pid > 0 && startOf(pid) == f[len(f)-1]
}

type state struct {
	Seq      int             `json:"seq"`
	Messages []message       `json:"messages"`
	Nudged   map[string]int  `json:"nudged"`  // key → highest seq already announced to that key
	Waiters  map[string]int  `json:"waiters"` // key → pid of the one live --wait
	Checks   []check         `json:"checks"`
	TestAt   string          `json:"test_at,omitempty"`
	Clients  []string        `json:"mcp_clients"`
	Shims    map[string]shim `json:"shims"`
	Calls    []string        `json:"tool_calls,omitempty"` // raw tools/call params, to see per-thread metadata
}

func stateDir() string {
	if d := os.Getenv("PROTO_INBOX_DIR"); d != "" {
		return d
	}
	exe, _ := os.Executable()
	return filepath.Dir(exe)
}

// withState runs f under an exclusive lock and saves what it leaves behind.
func withState(f func(s *state)) {
	dir := stateDir()
	lock, err := os.OpenFile(filepath.Join(dir, "PROTOTYPE-wipe-me.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		panic(err)
	}
	defer lock.Close()
	lockFile(lock)
	path := filepath.Join(dir, "PROTOTYPE-wipe-me-state.json")
	var s state
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	if s.Nudged == nil {
		s.Nudged = map[string]int{}
	}
	if s.Waiters == nil {
		s.Waiters = map[string]int{}
	}
	if s.Shims == nil {
		s.Shims = map[string]shim{}
	}
	f(&s)
	if len(s.Checks) > 200 {
		s.Checks = s.Checks[len(s.Checks)-200:]
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	_ = os.WriteFile(path, b, 0o600)
}

func now() string { return time.Now().Format("15:04:05") }

func main() {
	attachConsole()
	myChain = ancestry()
	if len(os.Args) < 2 {
		fmt.Println("usage: weftcut-proto say <text> | status | inbox [flags] | mcp")
		os.Exit(1)
	}
	switch os.Args[1] {
	case "say":
		text := template(strings.Join(os.Args[2:], " "))
		withState(func(s *state) {
			s.Seq++
			s.Messages = append(s.Messages, message{Seq: s.Seq, Text: text, At: now()})
		})
		printStatus()
	case "status":
		printStatus()
	case "inbox":
		os.Exit(inbox(os.Args[2:]))
	case "mcp":
		serveMCP()
	default:
		fmt.Println("unknown subcommand")
		os.Exit(1)
	}
}

func printStatus() {
	withState(func(s *state) {
		b, _ := json.MarshalIndent(s, "", "  ")
		fmt.Println(string(b))
	})
}

// --- the hook primitive ---

type outcome struct {
	exit           int
	stdout, stderr string
}

func inbox(args []string) int {
	fs := flag.NewFlagSet("inbox", flag.ExitOnError)
	checkMode := fs.Bool("check", false, "answer at once")
	waitMode := fs.Bool("wait", false, "block until a new user message, then answer")
	key := fs.String("key", "", "who is asking; one announcement and one waiter per key")
	hookStdin := fs.Bool("hook-stdin", false, "read the host's hook JSON on stdin; take the key from session_id / conversationId / sessionId")
	asJSON := fs.Bool("json", false, "print the raw result as JSON on stdout (for a wrapper script)")
	maxWait := fs.Duration("max-wait", 50*time.Minute, "--wait gives up after this and answers 'none' (stay under the host's hook timeout)")
	var unread, none outcome
	fs.IntVar(&unread.exit, "unread-exit", 0, "exit code when there is something new")
	fs.StringVar(&unread.stdout, "unread-stdout", "", "stdout template when there is something new")
	fs.StringVar(&unread.stderr, "unread-stderr", "", "stderr template when there is something new")
	fs.IntVar(&none.exit, "none-exit", 0, "exit code when there is nothing new")
	fs.StringVar(&none.stdout, "none-stdout", "", "stdout template when there is nothing new")
	fs.StringVar(&none.stderr, "none-stderr", "", "stderr template when there is nothing new")
	_ = fs.Parse(args)

	if *hookStdin {
		var in map[string]any
		_ = json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&in)
		if *key == "" {
			for _, k := range []string{"session_id", "conversationId", "sessionId"} {
				if v, ok := in[k].(string); ok && v != "" {
					*key = v
					break
				}
			}
		}
	}
	if *key == "" {
		*key = "default"
	}
	cwd, _ := os.Getwd()
	mode := "check"
	if *waitMode {
		mode = "wait"
	} else if !*checkMode {
		fmt.Fprintln(os.Stderr, "need --check or --wait")
		return 64
	}

	if mode == "wait" {
		me := os.Getpid()
		withState(func(s *state) {
			// Newest waiter wins: a host that starts one per turn end must not
			// stack them (each would wake the session once).
			if old, ok := s.Waiters[*key]; ok && old != me {
				if p, err := os.FindProcess(old); err == nil {
					_ = p.Kill()
				}
			}
			s.Waiters[*key] = me
			s.Checks = append(s.Checks, mk(s, "wait-start", *key, cwd, ""))
		})
		deadline := time.Now().Add(*maxWait)
		for {
			var n int
			var text string
			replaced := false
			withState(func(s *state) {
				if s.Waiters[*key] != me {
					replaced = true
					return
				}
				n, text = announce(s, *key)
				if n > 0 || time.Now().After(deadline) {
					delete(s.Waiters, *key)
					s.Checks = append(s.Checks, mk(s, "wait-end", *key, cwd, strconv.Itoa(n)+" new"))
				}
			})
			if replaced {
				return emit(none, 0, "", *asJSON)
			}
			if n > 0 {
				return emit(unread, n, text, *asJSON)
			}
			if time.Now().After(deadline) {
				return emit(none, 0, "", *asJSON)
			}
			time.Sleep(time.Second)
		}
	}

	var n int
	var text string
	withState(func(s *state) {
		n, text = announce(s, *key)
		s.Checks = append(s.Checks, mk(s, "check", *key, cwd, strconv.Itoa(n)+" new"))
	})
	if n > 0 {
		return emit(unread, n, text, *asJSON)
	}
	return emit(none, 0, "", *asJSON)
}

// announce reports the unseen user messages this key has not been told about
// yet, and records that it now has been. It never marks anything seen: only
// read_tacks does that.
func announce(s *state, key string) (int, string) {
	n, top := 0, s.Nudged[key]
	for _, m := range s.Messages {
		if m.SeenAt == "" && m.Seq > s.Nudged[key] {
			n++
			if m.Seq > top {
				top = m.Seq
			}
		}
	}
	if n == 0 {
		return 0, ""
	}
	s.Nudged[key] = top
	return n, fmt.Sprintf("WeftCut: the user wrote %d new tack message(s). Read them with the read_tacks tool of the weftcut-proto MCP server.", n)
}

func emit(o outcome, n int, text string, asJSON bool) int {
	if asJSON {
		b, _ := json.Marshal(map[string]any{"new": n, "text": text})
		fmt.Println(string(b))
		return o.exit
	}
	quoted, _ := json.Marshal(text)
	r := strings.NewReplacer("{text}", text, "{text_json}", string(quoted[1:len(quoted)-1]), "{count}", strconv.Itoa(n))
	if t := template(o.stdout); t != "" {
		fmt.Println(r.Replace(t))
	}
	if t := template(o.stderr); t != "" {
		fmt.Fprintln(os.Stderr, r.Replace(t))
	}
	return o.exit
}

// template is t, or the contents of file f when t is "@f": a hook command
// line then carries no JSON, whatever shell the host quotes it through.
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

// --- MCP server (stdio, just enough JSON-RPC) ---

const instructions = `weftcut-proto simulates WeftCut tacks: the user can write you messages at any time from the editor. read_tacks reads them.

The user may write while you are idle or busy. If your host (agent CLI) can run a command on a hook (for example when a turn ends) or can notify you when a background command finishes, you can set yourself up to be told about new messages. Everything host-specific is yours to fill in; WeftCut only offers this command:

  <BIN> inbox --check | --wait [--key K] [--hook-stdin]
      [--unread-exit N] [--unread-stdout TEMPLATE] [--unread-stderr TEMPLATE]
      [--none-exit N]   [--none-stdout TEMPLATE]   [--none-stderr TEMPLATE]
      [--json] [--max-wait DURATION]

--check answers at once; --wait blocks until there is a new message (one live waiter per key; a newer one replaces the older). Templates may use {text}, {text_json} (JSON-string-escaped, without quotes) and {count}. Each new message is announced once per key, so a hook that blocks a turn end will not loop. --hook-stdin reads the host's hook JSON and takes the key from it. --json prints {"new":n,"text":...} for a wrapper script when templates are not enough.

If you set this up: tell the user exactly what you will change in your host's configuration and get their approval (never write it into a shared project file), then call test_wake, end your turn, and check wake_status afterwards. If your host has no such capability, do nothing: the user will ask you to read tacks.`

func serveMCP() {
	exe, _ := os.Executable()
	instr := strings.ReplaceAll(instructions, "<BIN>", exe)
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<24)
	out := json.NewEncoder(os.Stdout)
	for in.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(in.Bytes(), &req) != nil || req.ID == nil {
			continue
		}
		var result any
		switch req.Method {
		case "initialize":
			var p struct {
				ProtocolVersion string `json:"protocolVersion"`
				ClientInfo      struct {
					Name    string `json:"name"`
					Version string `json:"version"`
				} `json:"clientInfo"`
			}
			_ = json.Unmarshal(req.Params, &p)
			withState(func(s *state) {
				s.Clients = append(s.Clients, now()+" "+p.ClientInfo.Name+" "+p.ClientInfo.Version+" chain="+strings.Join(myChain, " < "))
				if len(myChain) > 1 {
					s.Shims[myChain[0]] = shim{myChain[0], myChain[1], p.ClientInfo.Name, now()}
				}
			})
			pv := p.ProtocolVersion
			if pv == "" || pv > "2025-11-25" {
				pv = "2025-11-25"
			}
			result = map[string]any{
				"protocolVersion": pv,
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "weftcut-proto", "version": "0"},
				"instructions":    instr,
			}
		case "ping":
			result = map[string]any{}
		case "tools/list":
			result = map[string]any{"tools": tools()}
		case "tools/call":
			var p struct {
				Name string `json:"name"`
			}
			_ = json.Unmarshal(req.Params, &p)
			raw := string(req.Params)
			withState(func(s *state) { s.Calls = append(s.Calls, now()+" "+raw) })
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": callTool(p.Name)}}}
		default:
			_ = out.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32601, "message": "method not found"}})
			continue
		}
		_ = out.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
	}
	if len(myChain) > 0 {
		withState(func(s *state) { delete(s.Shims, myChain[0]) })
	}
}

func tools() []any {
	empty := map[string]any{"type": "object", "properties": map[string]any{}}
	return []any{
		map[string]any{"name": "read_tacks", "description": "Read the user's tack messages you have not read yet, and mark them read.", "inputSchema": empty},
		map[string]any{"name": "test_wake", "description": "Plant a test message so you can check that the hook you configured tells you about new messages. End your turn after calling it.", "inputSchema": empty},
		map[string]any{"name": "wake_status", "description": "Show what WeftCut has observed of your hook: the inbox checks it made and whether one announced the latest test message.", "inputSchema": empty},
	}
}

func callTool(name string) string {
	var reply string
	withState(func(s *state) {
		switch name {
		case "read_tacks":
			var b strings.Builder
			for i := range s.Messages {
				m := &s.Messages[i]
				if m.SeenAt == "" {
					m.SeenAt = now()
					fmt.Fprintf(&b, "#%d (%s) %s\n", m.Seq, m.At, m.Text)
				}
			}
			reply = b.String()
			if reply == "" {
				reply = "No unread messages."
			}
		case "test_wake":
			s.Seq++
			s.TestAt = now()
			s.Messages = append(s.Messages, message{Seq: s.Seq, Text: "Wake test: if you are reading this because your hook told you, the setup works. Reply 'wake test received'.", At: s.TestAt, Test: true})
			reply = "Test message #" + strconv.Itoa(s.Seq) + " planted. End your turn now; if your hook works you will be told about it."
		case "wake_status":
			var b strings.Builder
			fmt.Fprintf(&b, "Last test planted at %s.\nRecent inbox checks:\n", s.TestAt)
			start := len(s.Checks) - 10
			if start < 0 {
				start = 0
			}
			for _, c := range s.Checks[start:] {
				fmt.Fprintf(&b, "  %s %s key=%s cwd=%s %s\n", c.At, c.Mode, c.Key, c.Cwd, c.Result)
			}
			fmt.Fprintf(&b, "Live waiters: %v\n", s.Waiters)
			reply = b.String()
		default:
			reply = "unknown tool"
		}
	})
	return reply
}
