// PROTOTYPE — throwaway, never merge. See README.md.
//
// Question: can a hook command learn "there is a new tack for this session"
// from one small file the app writes, with no channel to the app of its own?
//
//	weftcut-proto app                      the app stand-in: owns signal.json
//	weftcut-proto mcp                      the bridge stand-in (stdio MCP)
//	weftcut-proto say [--to ID] <text>     the user writes a tack
//	weftcut-proto inbox --check|--wait     the hook primitive: reads files only
//	weftcut-proto inbox test               a test nudge, CLI to CLI
//	weftcut-proto status
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Files, all in one folder (beside the binary, or PROTO_INBOX_DIR):
//
//	rendezvous.json   app-owned: the stand-in for the real port + token file
//	signal.json       app-owned: who is connected and what each has unread
//	inbox/<key>.json  CLI-owned: what this key was already told, its waiter
//	inbox/test.json   CLI-owned: the last test nudge
//	inbox/log.jsonl   CLI-owned: one line per check, for this prototype only

// mark is what one identity has unread: the highest seq and how many.
type mark struct {
	Top   int `json:"top"`
	Count int `json:"count"`
}

// conn is one bridge's connection as the app sees it. Host is the process
// that spawned the bridge; Sessions are the host session ids its tool calls
// carried in _meta (Codex), each with its own unread mark.
type conn struct {
	ID       string          `json:"id"`
	Client   string          `json:"client"`
	Host     string          `json:"host"`
	Unread   mark            `json:"unread"`
	Sessions map[string]mark `json:"sessions"`
}

// sig holds counters and identities, never tack text.
type sig struct {
	App         string `json:"app"` // "pid:name:start": a file whose app is gone is ignored
	At          string `json:"at"`
	Connections []conn `json:"connections"`
}

type keyState struct {
	Announced int    `json:"announced"`
	Test      int64  `json:"test"`
	Waiter    string `json:"waiter,omitempty"`
}

var (
	dir     string
	myChain []string
)

func stateDir() string {
	if d := os.Getenv("PROTO_INBOX_DIR"); d != "" {
		return d
	}
	exe, _ := os.Executable()
	return filepath.Dir(exe)
}

func now() string { return time.Now().Format("15:04:05.000") }

// alive reports whether a "pid:name:start" entry is still that same process.
func alive(entry string) bool {
	f := strings.Split(entry, ":")
	if len(f) < 3 {
		return false
	}
	pid, _ := strconv.Atoi(f[0])
	return pid > 0 && startOf(pid) == f[len(f)-1]
}

// writeAtomic replaces path by temp + rename. On Windows the rename fails
// while a reader holds the file without FILE_SHARE_DELETE, so it retries.
func writeAtomic(path string, b []byte) {
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if os.WriteFile(tmp, b, 0o600) != nil {
		return
	}
	for i := 0; i < 100; i++ {
		if os.Rename(tmp, path) == nil {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	_ = os.Remove(tmp)
}

func readJSON(path string, v any) bool {
	b, err := readShared(path)
	return err == nil && json.Unmarshal(b, v) == nil
}

func main() {
	attachConsole()
	myChain = ancestry()
	dir = stateDir()
	_ = os.MkdirAll(filepath.Join(dir, "inbox"), 0o700)
	if len(os.Args) < 2 {
		fmt.Println("usage: weftcut-proto app | mcp | say [--to ID] <text> | inbox --check|--wait|test | status")
		os.Exit(1)
	}
	switch os.Args[1] {
	case "app":
		serveApp()
	case "mcp":
		serveMCP()
	case "say":
		args, to := os.Args[2:], ""
		if len(args) > 1 && args[0] == "--to" {
			to, args = args[1], args[2:]
		}
		res, err := rpc(rpcReq{Op: "say", Text: template(strings.Join(args, " ")), To: to})
		if err != nil {
			fmt.Println("app stand-in is not running:", err)
			os.Exit(1)
		}
		fmt.Println("tack", res.Seq)
	case "inbox":
		os.Exit(inbox(os.Args[2:]))
	case "status":
		for _, f := range []string{"signal.json", "inbox/test.json"} {
			b, _ := os.ReadFile(filepath.Join(dir, filepath.FromSlash(f)))
			fmt.Printf("== %s\n%s\n", f, b)
		}
	default:
		fmt.Println("unknown subcommand")
		os.Exit(1)
	}
}

// --- the app stand-in: the single writer of signal.json ---

type tack struct {
	Seq      int
	Text, To string
	ReadBy   map[string]bool
}

type rpcReq struct {
	Op      string `json:"op"`
	ID      string `json:"id,omitempty"`
	Client  string `json:"client,omitempty"`
	Host    string `json:"host,omitempty"`
	Session string `json:"session,omitempty"`
	Text    string `json:"text,omitempty"`
	To      string `json:"to,omitempty"`
}

type rpcRes struct {
	Texts []string `json:"texts"`
	Seq   int      `json:"seq"`
}

type appState struct {
	mu    sync.Mutex
	seq   int
	tacks []*tack
	conns map[string]*conn
}

// unread is what identity x (a connection, or a session of connection c) has
// not read: tacks addressed to nobody, to x, or to its connection.
func (a *appState) unread(x, c string) mark {
	var m mark
	for _, t := range a.tacks {
		if (t.To == "" || t.To == x || t.To == c) && !t.ReadBy[x] {
			m.Count++
			if t.Seq > m.Top {
				m.Top = t.Seq
			}
		}
	}
	return m
}

func (a *appState) publish() {
	s := sig{App: myChain[0], At: now(), Connections: []conn{}}
	ids := make([]string, 0, len(a.conns))
	for id := range a.conns {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		c := a.conns[id]
		c.Unread = a.unread(c.ID, c.ID)
		for sid := range c.Sessions {
			c.Sessions[sid] = a.unread(sid, c.ID)
		}
		s.Connections = append(s.Connections, *c)
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	writeAtomic(filepath.Join(dir, "signal.json"), b)
}

func (a *appState) handle(r rpcReq) rpcRes {
	a.mu.Lock()
	defer a.mu.Unlock()
	var res rpcRes
	if r.ID != "" && r.Op != "close" {
		c := a.conns[r.ID]
		if c == nil {
			c = &conn{ID: r.ID, Client: r.Client, Host: r.Host, Sessions: map[string]mark{}}
			a.conns[r.ID] = c
		}
		if r.Session != "" {
			c.Sessions[r.Session] = mark{}
		}
	}
	switch r.Op {
	case "say":
		a.seq++
		a.tacks = append(a.tacks, &tack{Seq: a.seq, Text: r.Text, To: r.To, ReadBy: map[string]bool{}})
		res.Seq = a.seq
	case "read":
		x := r.Session
		if x == "" {
			x = r.ID
		}
		for _, t := range a.tacks {
			if (t.To == "" || t.To == x || t.To == r.ID) && !t.ReadBy[x] {
				t.ReadBy[x] = true
				res.Texts = append(res.Texts, fmt.Sprintf("#%d %s", t.Seq, t.Text))
			}
		}
	case "close":
		delete(a.conns, r.ID)
	}
	a.publish()
	return res
}

func serveApp() {
	a := &appState{conns: map[string]*conn{}}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	b, _ := json.Marshal(map[string]int{"port": ln.Addr().(*net.TCPAddr).Port})
	writeAtomic(filepath.Join(dir, "rendezvous.json"), b)
	a.mu.Lock()
	a.publish()
	a.mu.Unlock()
	// The real app learns a bridge is gone when its connection closes. Here a
	// tick drops the connections whose bridge process no longer exists.
	go func() {
		for range time.Tick(time.Second) {
			a.mu.Lock()
			dropped := false
			for id := range a.conns {
				if !alive(id) {
					delete(a.conns, id)
					dropped = true
				}
			}
			if dropped {
				a.publish()
			}
			a.mu.Unlock()
		}
	}()
	// An orderly exit removes the files; a kill leaves them, and readers have
	// to notice the app is gone on their own.
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-stop
		_ = os.Remove(filepath.Join(dir, "signal.json"))
		_ = os.Remove(filepath.Join(dir, "rendezvous.json"))
		os.Exit(0)
	}()
	fmt.Println("app stand-in on", ln.Addr(), "as", myChain[0])
	_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var r rpcReq
		_ = json.NewDecoder(req.Body).Decode(&r)
		_ = json.NewEncoder(w).Encode(a.handle(r))
	}))
}

// rpc is the bridge's (and say's) one way to the app: the stand-in for /mcp.
// The inbox command never calls it.
func rpc(r rpcReq) (rpcRes, error) {
	var res rpcRes
	var rv struct {
		Port int `json:"port"`
	}
	if !readJSON(filepath.Join(dir, "rendezvous.json"), &rv) {
		return res, fmt.Errorf("no rendezvous file")
	}
	b, _ := json.Marshal(r)
	c := http.Client{Timeout: 3 * time.Second}
	resp, err := c.Post("http://127.0.0.1:"+strconv.Itoa(rv.Port)+"/", "application/json", bytes.NewReader(b))
	if err != nil {
		return res, err
	}
	defer resp.Body.Close()
	return res, json.NewDecoder(resp.Body).Decode(&res)
}

// --- the hook primitive: files only ---

type outcome struct {
	exit           int
	stdout, stderr string
}

// resolve finds what this process has unread. Identity is the host session id
// when some connection has reported it, else the connections whose host is
// one of this process's ancestors. A host any of whose connections report
// session ids is matched by session id only.
func resolve(session string) (gate string, m mark, ident []string) {
	var s sig
	if !readJSON(filepath.Join(dir, "signal.json"), &s) {
		return "no-app", m, nil
	}
	if !alive(s.App) {
		return "stale", m, nil
	}
	sessionHosts := map[string]bool{}
	for _, c := range s.Connections {
		if len(c.Sessions) > 0 {
			sessionHosts[c.Host] = true
		}
		if u, ok := c.Sessions[session]; ok && session != "" {
			gate, ident = "session", append(ident, c.ID)
			if u.Count > m.Count {
				m.Count = u.Count
			}
			if u.Top > m.Top {
				m.Top = u.Top
			}
		}
	}
	if gate != "" {
		return gate, m, ident
	}
	for _, c := range s.Connections {
		if sessionHosts[c.Host] {
			continue
		}
		for _, a := range myChain {
			if a == c.Host {
				gate, ident = "ancestry", append(ident, c.ID)
				if c.Unread.Count > m.Count {
					m.Count = c.Unread.Count
				}
				if c.Unread.Top > m.Top {
					m.Top = c.Unread.Top
				}
			}
		}
	}
	if gate == "" {
		gate = "unpaired"
	}
	return gate, m, ident
}

func logCheck(mode, key, gate, result string, ident []string) {
	cwd, _ := os.Getwd()
	b, _ := json.Marshal(map[string]any{"at": now(), "mode": mode, "key": key, "gate": gate, "result": result, "ident": ident, "cwd": cwd, "chain": myChain})
	f, err := os.OpenFile(filepath.Join(dir, "inbox", "log.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(b, '\n'))
}

func inbox(args []string) int {
	testPath := filepath.Join(dir, "inbox", "test.json")
	if len(args) > 0 && args[0] == "test" {
		b, _ := json.Marshal(map[string]any{"n": time.Now().UnixNano(), "at": now()})
		writeAtomic(testPath, b)
		fmt.Println("test nudge written; a hook that works will announce it once")
		return 0
	}
	fs := flag.NewFlagSet("inbox", flag.ExitOnError)
	checkMode := fs.Bool("check", false, "answer at once")
	waitMode := fs.Bool("wait", false, "block until there is something new, then answer")
	key := fs.String("key", "", "who is asking; one announcement and one waiter per key")
	hookStdin := fs.Bool("hook-stdin", false, "read the host's hook JSON on stdin; take the session id (and the key) from it")
	maxWait := fs.Duration("max-wait", 50*time.Minute, "--wait gives up after this and answers 'none'")
	poll := fs.Duration("poll", 250*time.Millisecond, "how often --wait looks at the files")
	var unread, none outcome
	fs.IntVar(&unread.exit, "unread-exit", 0, "exit code when there is something new")
	fs.StringVar(&unread.stdout, "unread-stdout", "", "stdout template when there is something new")
	fs.StringVar(&unread.stderr, "unread-stderr", "", "stderr template when there is something new")
	fs.IntVar(&none.exit, "none-exit", 0, "exit code when there is nothing new")
	fs.StringVar(&none.stdout, "none-stdout", "", "stdout template when there is nothing new")
	fs.StringVar(&none.stderr, "none-stderr", "", "stderr template when there is nothing new")
	_ = fs.Parse(args)

	session := ""
	if *hookStdin {
		var in map[string]any
		_ = json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&in)
		for _, k := range []string{"session_id", "conversationId", "sessionId"} {
			if v, ok := in[k].(string); ok && v != "" {
				session = v
				break
			}
		}
	}
	if *key == "" {
		*key = session
	}
	if *key == "" {
		*key = "default"
	}
	if session == "" {
		session = *key
	}
	if !*waitMode && !*checkMode {
		fmt.Fprintln(os.Stderr, "need --check, --wait or test")
		return 64
	}
	keyPath := filepath.Join(dir, "inbox", strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r == ':' {
			return '_'
		}
		return r
	}, *key)+".json")
	me := "?"
	if len(myChain) > 0 {
		me = myChain[0]
	}

	// look answers once: what is new for this key, having recorded that it has
	// now been told. It never marks a tack read: only read_tacks does.
	look := func(mode string) (n int, text, gate string, replaced bool) {
		var st keyState
		readJSON(keyPath, &st)
		if mode == "wait" && st.Waiter != me {
			return 0, "", "", true
		}
		gate, m, ident := resolve(session)
		var t struct {
			N int64 `json:"n"`
		}
		paired := gate == "session" || gate == "ancestry"
		switch {
		case paired && readJSON(testPath, &t) && t.N > st.Test:
			st.Test, n, text = t.N, 1, "WeftCut test nudge: the hook works."
		case paired && m.Top > st.Announced:
			st.Announced, n = m.Top, m.Count
			text = fmt.Sprintf("WeftCut: the user wrote %d new tack message(s). Read them with the read_tacks tool of the weftcut-proto MCP server.", n)
		}
		if n > 0 || mode == "check" {
			if n > 0 {
				b, _ := json.Marshal(st)
				writeAtomic(keyPath, b)
			}
			logCheck(mode, *key, gate, strconv.Itoa(n)+" new", ident)
		}
		return n, text, gate, false
	}

	if *checkMode {
		n, text, _, _ := look("check")
		if n > 0 {
			return emit(unread, n, text)
		}
		return emit(none, 0, "")
	}

	// One live waiter per key, the newest: an older one sees its name gone
	// from the key file and leaves quietly.
	var st keyState
	readJSON(keyPath, &st)
	st.Waiter = me
	b, _ := json.Marshal(st)
	writeAtomic(keyPath, b)
	gate0, _, ident0 := resolve(session)
	logCheck("wait-start", *key, gate0, "", ident0)
	deadline := time.Now().Add(*maxWait)
	for {
		n, text, gate, replaced := look("wait")
		if replaced {
			logCheck("wait-replaced", *key, "", "", nil)
			return emit(none, 0, "")
		}
		if n > 0 {
			return emit(unread, n, text)
		}
		if time.Now().After(deadline) {
			logCheck("wait-timeout", *key, gate, "", nil)
			return emit(none, 0, "")
		}
		time.Sleep(*poll)
	}
}

func emit(o outcome, n int, text string) int {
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

// --- the bridge stand-in (stdio MCP, just enough JSON-RPC) ---

const instructions = `weftcut-proto simulates WeftCut tacks: the user can write you messages at any time from the editor. read_tacks reads them.

The user may write while you are idle or busy. If your host (agent CLI) can run a command on a hook (for example when a turn ends) or can notify you when a background command finishes, you can set yourself up to be told about new messages. Everything host-specific is yours to fill in; WeftCut only offers this command:

  <BIN> inbox --check | --wait [--key K] [--hook-stdin]
      [--unread-exit N] [--unread-stdout TEMPLATE] [--unread-stderr TEMPLATE]
      [--none-exit N]   [--none-stdout TEMPLATE]   [--none-stderr TEMPLATE]
      [--max-wait DURATION]
  <BIN> inbox test

--check answers at once; --wait blocks until there is something new (one live waiter per key; a newer one replaces the older). Templates may use {text}, {text_json} (JSON-string-escaped, without quotes) and {count}; a template starting with @ is read from that file. The text never holds a tack's content, only that there is one: read it with read_tacks. Each new message is announced once per key, so a hook that blocks a turn end will not loop. --hook-stdin reads the host's hook JSON and takes the session id from it. The command stays silent in a session that is not connected to WeftCut.

If you set this up: put it in your host's user-level configuration, tell the user exactly what you will change and get their approval, then run "<BIN> inbox test" and end your turn: a working hook tells you about the test nudge. If your host has no such capability, do nothing: the user will ask you to read tacks.`

func serveMCP() {
	exe, _ := os.Executable()
	instr := strings.ReplaceAll(instructions, "<BIN>", exe)
	me := rpcReq{}
	if len(myChain) > 1 {
		me.ID, me.Host = myChain[0], myChain[1]
	}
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
					Name string `json:"name"`
				} `json:"clientInfo"`
			}
			_ = json.Unmarshal(req.Params, &p)
			me.Client = p.ClientInfo.Name
			r := me
			r.Op = "register"
			_, _ = rpc(r)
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
			result = map[string]any{"tools": []any{map[string]any{
				"name":        "read_tacks",
				"description": "Read the user's unread tack messages and mark them read.",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			}}}
		case "tools/call":
			// The session id a host puts in _meta (Codex: sessionId) is the
			// only thing that tells its threads apart on one connection.
			var p struct {
				Meta map[string]json.RawMessage `json:"_meta"`
			}
			_ = json.Unmarshal(req.Params, &p)
			r := me
			r.Op = "read"
			for _, k := range []string{"sessionId", "antigravity.google/conversation_id"} {
				var v string
				if json.Unmarshal(p.Meta[k], &v) == nil && v != "" {
					r.Session = v
					break
				}
			}
			keys := make([]string, 0, len(p.Meta))
			for k := range p.Meta {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			logCheck("tool-call", me.Client, "", "meta keys: "+strings.Join(keys, ","), []string{r.Session})
			text := "The app is not running."
			if res, err := rpc(r); err == nil {
				text = "No unread tack messages."
				if len(res.Texts) > 0 {
					text = strings.Join(res.Texts, "\n")
				}
			}
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}
		default:
			_ = out.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32601, "message": "method not found"}})
			continue
		}
		_ = out.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
	}
	r := me
	r.Op = "close"
	_, _ = rpc(r)
}
