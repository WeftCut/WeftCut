// PROTOTYPE — throwaway, never merge. See README.md.
//
// Question: is an inbox beside MCP, asked through the weftcut command (not
// shown to agents as a tool), simple and reliable under every host?
//
//	weftcut-proto app                      the app stand-in: /  (stands for /mcp) and /inbox
//	weftcut-proto mcp                      the bridge stand-in (stdio MCP)
//	weftcut-proto say [--to ID] <text>     the user writes a tack
//	weftcut-proto inbox --check|--wait     the hook primitive: asks the app's inbox
//	weftcut-proto inbox test               a test nudge through the app
//	weftcut-proto status                   what the app's panel would show
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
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

// Files, in one folder (beside the binary, or PROTO_INBOX_DIR):
//
//	rendezvous.json   app-owned: the stand-in for the real port + token file
//	log.jsonl         one line per inbox call, for this prototype only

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

func main() {
	attachConsole()
	myChain = ancestry()
	dir = stateDir()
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
		var res rpcRes
		if err := post(context.Background(), "/", rpcReq{Op: "say", Text: template(strings.Join(args, " ")), To: to}, &res); err != nil {
			fmt.Println("app stand-in is not running:", err)
			os.Exit(1)
		}
		fmt.Println("tack", res.Seq)
	case "inbox":
		os.Exit(inbox(os.Args[2:]))
	case "status":
		var v any
		if err := post(context.Background(), "/status", struct{}{}, &v); err != nil {
			fmt.Println("app stand-in is not running:", err)
			os.Exit(1)
		}
		b, _ := json.MarshalIndent(v, "", "  ")
		fmt.Println(string(b))
	default:
		fmt.Println("unknown subcommand")
		os.Exit(1)
	}
}

// post sends one JSON request to the app stand-in. The port is read from the
// rendezvous file at every call, as the real bridge does, so an app that
// restarted on another port is found again.
func post(ctx context.Context, path string, in, out any) error {
	var rv struct {
		Port int `json:"port"`
	}
	b, err := os.ReadFile(filepath.Join(dir, "rendezvous.json"))
	if err != nil || json.Unmarshal(b, &rv) != nil {
		return fmt.Errorf("no rendezvous file")
	}
	body, _ := json.Marshal(in)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1:"+strconv.Itoa(rv.Port)+path, bytes.NewReader(body))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

// --- the app stand-in ---

type tack struct {
	Seq      int
	Text, To string
	ReadBy   map[string]bool
}

// conn is one bridge's connection. Host is the process that spawned the
// bridge; Sessions are the host session ids its tool calls carried in _meta.
type conn struct {
	ID       string          `json:"id"`
	Client   string          `json:"client"`
	Host     string          `json:"host"`
	Sessions map[string]bool `json:"sessions"`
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

// inboxReq is everything the command tells the app: who is asking (the hook's
// session id, its process ancestry) and under which key.
type inboxReq struct {
	Op      string   `json:"op"` // check | wait | ack | test
	Key     string   `json:"key"`
	Session string   `json:"session,omitempty"`
	Chain   []string `json:"chain,omitempty"`
	All     bool     `json:"all,omitempty"` // listen as the user: every new tack, no agent session
	MaxWait int64    `json:"max_wait_ms,omitempty"`
	Top     int      `json:"top,omitempty"`
	Test    int64    `json:"test,omitempty"`
}

type inboxRes struct {
	New      int      `json:"new"`
	Kind     string   `json:"kind,omitempty"` // tack | test
	Top      int      `json:"top,omitempty"`
	Test     int64    `json:"test,omitempty"`
	Gate     string   `json:"gate"`
	Ident    []string `json:"ident,omitempty"`
	Replaced bool     `json:"replaced,omitempty"`
}

// keyRec is what the app remembers per asking key. A nudge handed out is
// "pending" for a short lease: not repeated to a second asker meanwhile, and
// handed out again if the command never acknowledges it.
type keyRec struct {
	Announced int       `json:"announced"`
	Test      int64     `json:"test"`
	PendTop   int       `json:"-"`
	PendTest  int64     `json:"-"`
	PendUntil time.Time `json:"-"`
	Watching  string    `json:"watching,omitempty"` // since when a --wait is open
	Gate      string    `json:"gate,omitempty"`
	cancel    chan struct{}
}

type appState struct {
	mu      sync.Mutex
	seq     int
	tacks   []*tack
	conns   map[string]*conn
	keys    map[string]*keyRec
	test    int64    // the last test nudge
	testFor []string // connections it is for; empty = every paired key
	changed chan struct{}
}

// bump wakes every open wait to look again. Call with the lock held.
func (a *appState) bump() {
	close(a.changed)
	a.changed = make(chan struct{})
}

// resolve finds who is asking. Identity is the host session id when some
// connection has reported it, else the connections whose host is one of the
// asker's ancestors. A host any of whose connections report session ids is
// matched by session id only.
func (a *appState) resolve(session string, chain []string) (gate string, ident []string) {
	sessionHosts := map[string]bool{}
	for _, c := range a.conns {
		if len(c.Sessions) > 0 {
			sessionHosts[c.Host] = true
		}
		if session != "" && c.Sessions[session] {
			ident = append(ident, c.ID)
		}
	}
	if len(ident) > 0 {
		sort.Strings(ident)
		return "session", ident
	}
	for _, c := range a.conns {
		if sessionHosts[c.Host] {
			continue
		}
		for _, p := range chain {
			if p == c.Host {
				ident = append(ident, c.ID)
			}
		}
	}
	if len(ident) > 0 {
		sort.Strings(ident)
		return "ancestry", ident
	}
	return "unpaired", nil
}

// unread counts what identity x of connection c has not read: tacks addressed
// to nobody, to x, or to its connection.
func (a *appState) unread(x, c string) (top, count int) {
	for _, t := range a.tacks {
		if (t.To == "" || t.To == x || t.To == c) && !t.ReadBy[x] {
			count++
			if t.Seq > top {
				top = t.Seq
			}
		}
	}
	return top, count
}

func (a *appState) key(k string) *keyRec {
	if a.keys[k] == nil {
		a.keys[k] = &keyRec{}
	}
	return a.keys[k]
}

// look answers one asker now, and leases what it hands out. Lock held.
func (a *appState) look(r inboxReq) inboxRes {
	k := a.key(r.Key)
	if r.All {
		// The user's own listener is no agent: it hears every tack written,
		// reads nothing, and is told each one once.
		k.Gate = "user"
		res := inboxRes{Gate: "user"}
		told := k.Announced
		if time.Now().Before(k.PendUntil) && k.PendTop > told {
			told = k.PendTop
		}
		if a.seq > told {
			res.New, res.Kind, res.Top = a.seq-told, "tack", a.seq
			k.PendTop, k.PendUntil = a.seq, time.Now().Add(5*time.Second)
		}
		return res
	}
	gate, ident := a.resolve(r.Session, r.Chain)
	k.Gate = gate
	res := inboxRes{Gate: gate, Ident: ident}
	if gate == "unpaired" {
		return res
	}
	told, toldTest := k.Announced, k.Test
	if time.Now().Before(k.PendUntil) {
		if k.PendTop > told {
			told = k.PendTop
		}
		if k.PendTest > toldTest {
			toldTest = k.PendTest
		}
	}
	forMe := len(a.testFor) == 0
	for _, t := range a.testFor {
		for _, i := range ident {
			forMe = forMe || t == i
		}
	}
	if a.test > toldTest && forMe {
		res.New, res.Kind, res.Test = 1, "test", a.test
		k.PendTest, k.PendUntil = a.test, time.Now().Add(5*time.Second)
		return res
	}
	top, count := 0, 0
	for _, c := range ident {
		x := c
		if gate == "session" {
			x = r.Session
		}
		if t, n := a.unread(x, c); t > top {
			top, count = t, n
		}
	}
	if top > told {
		res.New, res.Kind, res.Top = count, "tack", top
		k.PendTop, k.PendUntil = top, time.Now().Add(5*time.Second)
	}
	return res
}

func (a *appState) inbox(ctx context.Context, r inboxReq) inboxRes {
	a.mu.Lock()
	switch r.Op {
	case "ack":
		k := a.key(r.Key)
		if r.Top > k.Announced {
			k.Announced = r.Top
		}
		if r.Test > k.Test {
			k.Test = r.Test
		}
		a.mu.Unlock()
		return inboxRes{}
	case "test":
		a.test = time.Now().UnixNano()
		_, a.testFor = a.resolve(r.Session, r.Chain)
		a.bump()
		a.mu.Unlock()
		return inboxRes{}
	case "check":
		res := a.look(r)
		a.mu.Unlock()
		return res
	}
	// wait: one open wait per key, the newest. The older one is answered
	// "replaced" and leaves quietly.
	k := a.key(r.Key)
	if k.cancel != nil {
		close(k.cancel)
	}
	mine := make(chan struct{})
	k.cancel, k.Watching = mine, now()
	a.mu.Unlock()
	release := func() {
		if k.cancel == mine {
			k.cancel, k.Watching = nil, ""
		}
	}
	deadline := time.NewTimer(time.Duration(r.MaxWait) * time.Millisecond)
	defer deadline.Stop()
	for {
		a.mu.Lock()
		res := a.look(r)
		ch := a.changed
		if res.New > 0 {
			release()
			a.mu.Unlock()
			return res
		}
		a.mu.Unlock()
		select {
		case <-ch:
		case <-mine:
			return inboxRes{Replaced: true}
		case <-ctx.Done(): // the command went away: its host killed it
			a.mu.Lock()
			release()
			a.mu.Unlock()
			return res
		case <-deadline.C:
			a.mu.Lock()
			release()
			a.mu.Unlock()
			return res
		}
	}
}

func (a *appState) handle(r rpcReq) rpcRes {
	a.mu.Lock()
	defer a.mu.Unlock()
	var res rpcRes
	if r.ID != "" && r.Op != "close" {
		c := a.conns[r.ID]
		if c == nil {
			c = &conn{ID: r.ID, Client: r.Client, Host: r.Host, Sessions: map[string]bool{}}
			a.conns[r.ID] = c
		}
		if r.Session != "" {
			c.Sessions[r.Session] = true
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
	a.bump()
	return res
}

func serveApp() {
	a := &appState{conns: map[string]*conn{}, keys: map[string]*keyRec{}, changed: make(chan struct{})}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	b, _ := json.Marshal(map[string]int{"port": ln.Addr().(*net.TCPAddr).Port})
	rv := filepath.Join(dir, "rendezvous.json")
	_ = os.WriteFile(rv+".tmp", b, 0o600)
	_ = os.Rename(rv+".tmp", rv)
	// The real app learns a bridge is gone when its connection closes. Here a
	// tick drops the connections whose bridge process no longer exists.
	go func() {
		for range time.Tick(time.Second) {
			a.mu.Lock()
			for id := range a.conns {
				if !alive(id) {
					delete(a.conns, id)
					a.bump()
				}
			}
			a.mu.Unlock()
		}
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-stop
		_ = os.Remove(rv)
		os.Exit(0)
	}()
	fmt.Println("app stand-in on", ln.Addr())
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, req *http.Request) {
		var r rpcReq
		_ = json.NewDecoder(req.Body).Decode(&r)
		_ = json.NewEncoder(w).Encode(a.handle(r))
	})
	mux.HandleFunc("/inbox", func(w http.ResponseWriter, req *http.Request) {
		var r inboxReq
		_ = json.NewDecoder(req.Body).Decode(&r)
		_ = json.NewEncoder(w).Encode(a.inbox(req.Context(), r))
	})
	mux.HandleFunc("/status", func(w http.ResponseWriter, req *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"connections": a.conns, "keys": a.keys})
	})
	_ = http.Serve(ln, mux)
}

// --- the hook primitive ---

type outcome struct {
	exit           int
	stdout, stderr string
}

func logCall(mode, key string, res inboxRes, note string) {
	cwd, _ := os.Getwd()
	b, _ := json.Marshal(map[string]any{"at": now(), "mode": mode, "key": key, "gate": res.Gate, "new": res.New, "kind": res.Kind, "ident": res.Ident, "note": note, "cwd": cwd, "chain": myChain})
	f, err := os.OpenFile(filepath.Join(dir, "log.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(b, '\n'))
}

func inbox(args []string) int {
	if len(args) > 0 && args[0] == "test" {
		var res inboxRes
		if err := post(context.Background(), "/inbox", inboxReq{Op: "test", Chain: myChain}, &res); err != nil {
			fmt.Println("WeftCut is not running.")
			return 1
		}
		fmt.Println("test nudge sent; a hook that works will announce it once")
		return 0
	}
	fs := flag.NewFlagSet("inbox", flag.ExitOnError)
	checkMode := fs.Bool("check", false, "answer at once")
	waitMode := fs.Bool("wait", false, "block until there is something new, then answer")
	key := fs.String("key", "", "who is asking; one announcement and one waiter per key")
	hookStdin := fs.Bool("hook-stdin", false, "read the host's hook JSON on stdin; take the session id (and the key) from it")
	maxWait := fs.Duration("max-wait", 50*time.Minute, "--wait gives up after this and answers 'none'")
	all := fs.Bool("all", false, "listen as the user, not as an agent session: every new tack")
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
	req := inboxReq{Key: *key, Session: session, Chain: myChain, All: *all}

	// deliver prints the nudge, then tells the app it was handed over. Until
	// that acknowledgement the app would hand the same nudge out again.
	deliver := func(mode string, res inboxRes) int {
		text := fmt.Sprintf("WeftCut: the user wrote %d new tack message(s). Read them with the read_tacks tool of the weftcut-proto MCP server.", res.New)
		if res.Kind == "test" {
			text = "WeftCut test nudge: the hook works."
		}
		code := emit(unread, res.New, text)
		if os.Getenv("PROTO_NO_ACK") == "" { // test knob: a command that died before acknowledging
			var ack inboxRes
			_ = post(context.Background(), "/inbox", inboxReq{Op: "ack", Key: *key, Top: res.Top, Test: res.Test}, &ack)
		}
		logCall(mode, *key, res, "")
		return code
	}

	if *checkMode {
		req.Op = "check"
		var res inboxRes
		if err := post(context.Background(), "/inbox", req, &res); err != nil {
			logCall("check", *key, inboxRes{Gate: "no-app"}, "")
			return emit(none, 0, "")
		}
		if res.New > 0 {
			return deliver("check", res)
		}
		logCall("check", *key, res, "")
		return emit(none, 0, "")
	}

	// An app that is not running, or goes away mid-wait, is waited for: the
	// user may start it later, and it comes back on another port.
	logCall("wait-start", *key, inboxRes{}, "")
	deadline := time.Now().Add(*maxWait)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			logCall("wait-timeout", *key, inboxRes{}, "")
			return emit(none, 0, "")
		}
		req.Op, req.MaxWait = "wait", left.Milliseconds()
		var res inboxRes
		ctx, cancel := context.WithDeadline(context.Background(), deadline.Add(5*time.Second))
		err := post(ctx, "/inbox", req, &res)
		cancel()
		switch {
		case err != nil:
			logCall("wait-retry", *key, inboxRes{Gate: "no-app"}, err.Error())
			time.Sleep(time.Second)
		case res.Replaced:
			logCall("wait-replaced", *key, res, "")
			return emit(none, 0, "")
		case res.New > 0:
			return deliver("wait", res)
		}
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
	call := func(r rpcReq) (rpcRes, error) {
		var res rpcRes
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		return res, post(ctx, "/", r, &res)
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
			_, _ = call(r)
			// The real bridge reconnects by itself when the app comes back.
			go func() {
				for range time.Tick(time.Second) {
					_, _ = call(r)
				}
			}()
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
			// The session id a host puts in _meta is the only thing that tells
			// its threads apart on one connection.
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
			logCall("tool-call", me.Client, inboxRes{Ident: []string{r.Session}}, "")
			text := "The app is not running."
			if res, err := call(r); err == nil {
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
	_, _ = call(r)
}
