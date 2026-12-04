package mcp

import (
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/netguard"
	"diffstudy-go/internal/update"
)

// HTTPProtocolVersion is the stateless Streamable-HTTP revision this server speaks.
const HTTPProtocolVersion = "2026-07-28"

var httpSupportedVersions = []string{HTTPProtocolVersion}

const (
	catalogTTLMs        = 5 * 60 * 1000
	protocolVersionMeta = "io.modelcontextprotocol/protocolVersion"
	serverInfoMeta      = "io.modelcontextprotocol/serverInfo"
)

// HTTPOptions configures the HTTP transport.
type HTTPOptions struct {
	Options
	// AllowedOrigins are browser origins allowed besides loopback; nil reads
	// $DIFFSTUDY_ALLOWED_ORIGINS, and ["*"] disables the check.
	AllowedOrigins []string
	// Hostname to bind; "" reads $DIFFSTUDY_HOST, then loopback.
	Hostname string
}

func httpResult(id any, result jsonx.Obj) jsonx.Obj {
	return rpcResultMessage(id, result.Set("_meta", jsonx.Obj{{Key: serverInfoMeta, Value: serverInfo()}}))
}

func sortedBy(list any, key string) []any {
	items, _ := list.([]any)
	out := append([]any(nil), items...)
	sort.SliceStable(out, func(a, b int) bool {
		left, _ := out[a].(jsonx.Obj).Get(key)
		right, _ := out[b].(jsonx.Obj).Get(key)
		return fmt.Sprint(left) < fmt.Sprint(right)
	})
	return out
}

func cacheable(result jsonx.Obj, public bool) jsonx.Obj {
	if public {
		return result.Set("ttlMs", catalogTTLMs).Set("cacheScope", "public")
	}
	return result.Set("ttlMs", 0).Set("cacheScope", "private")
}

func (h *Handlers) dispatchHTTP(msg rpcMessage) (jsonx.Obj, int) {
	params := msg.params
	ok := func(result jsonx.Obj) (jsonx.Obj, int) { return httpResult(msg.id, result), http.StatusOK }
	failed := func(code int, message string, status int) (jsonx.Obj, int) {
		return rpcErrorMessage(msg.id, code, message, nil), status
	}
	fromErr := func(err error) (jsonx.Obj, int) {
		code, message := errorCode(err)
		return failed(code, message, http.StatusOK)
	}
	switch msg.method {
	case "ping":
		return ok(jsonx.Obj{})
	case "initialize", "server/discover":
		// `initialize` was retired by the stateless spec; answered like discover.
		flags := jsonx.Obj{{Key: "listChanged", Value: false}}
		return ok(jsonx.Obj{
			{Key: "protocolVersion", Value: HTTPProtocolVersion},
			{Key: "supportedVersions", Value: httpSupportedVersions},
			{Key: "serverInfo", Value: serverInfo()},
			{Key: "capabilities", Value: jsonx.Obj{{Key: "tools", Value: flags}, {Key: "resources", Value: flags}, {Key: "prompts", Value: flags}}},
			{Key: "instructions", Value: Instructions()},
			{Key: "ttlMs", Value: catalogTTLMs},
			{Key: "cacheScope", Value: "public"},
		})
	case "tools/list":
		tools, _ := h.ListTools().Get("tools")
		return ok(cacheable(jsonx.Obj{{Key: "tools", Value: sortedBy(tools, "name")}}, true))
	case "tools/call":
		name := paramString(params, "name")
		if name == "" {
			return failed(InvalidParams, "Invalid params: tool name is required", http.StatusBadRequest)
		}
		arguments, _ := params.Get("arguments")
		result, err := h.CallTool(name, arguments, CallContext{})
		if err != nil {
			return fromErr(err)
		}
		return ok(result)
	case "resources/list":
		// The list includes the user's saved results, so it is neither static nor shareable.
		resources, _ := h.ListResources().Get("resources")
		return ok(cacheable(jsonx.Obj{{Key: "resources", Value: sortedBy(resources, "uri")}}, false))
	case "resources/templates/list":
		templates, _ := h.ListResourceTemplates().Get("resourceTemplates")
		return ok(cacheable(jsonx.Obj{{Key: "resourceTemplates", Value: sortedBy(templates, "uriTemplate")}}, true))
	case "resources/read":
		uri := paramString(params, "uri")
		if uri == "" {
			return failed(InvalidParams, "Invalid params: resource uri is required", http.StatusBadRequest)
		}
		result, err := h.ReadResource(uri)
		if err != nil {
			return fromErr(err)
		}
		// Skill definitions are static and shareable; diffs and saved results are not.
		return ok(cacheable(result, strings.HasPrefix(uri, "skill://")))
	case "prompts/list":
		prompts, _ := h.ListPrompts().Get("prompts")
		return ok(cacheable(jsonx.Obj{{Key: "prompts", Value: sortedBy(prompts, "name")}}, true))
	case "prompts/get":
		name := paramString(params, "name")
		if name == "" {
			return failed(InvalidParams, "Invalid params: prompt name is required", http.StatusBadRequest)
		}
		result, err := h.GetPrompt(name, promptArguments(params))
		if err != nil {
			return fromErr(err)
		}
		return ok(cacheable(result, false))
	}
	// The spec requires 404 so clients can tell this from a legacy HTTP+SSE server.
	return failed(MethodNotFound, "Method not found: "+msg.method, http.StatusNotFound)
}

func decodeMcpName(value string) (string, bool) {
	if !strings.HasPrefix(value, "=?base64?") {
		return value, true
	}
	if !strings.HasSuffix(value, "?=") || len(value) < len("=?base64?")+2 {
		return "", false
	}
	decoded, err := base64.StdEncoding.DecodeString(value[len("=?base64?") : len(value)-2])
	if err != nil || !utf8.Valid(decoded) {
		return "", false
	}
	return string(decoded), true
}

// validateRequest checks the JSON-RPC envelope; nil means valid.
func validateRequest(obj jsonx.Obj) jsonx.Obj {
	idRaw, hasID := obj.Get("id")
	var id any
	switch idRaw.(type) {
	case string, interface{ Float64() (float64, error) }:
		id = idRaw
	}
	if v, _ := obj.Get("jsonrpc"); v != "2.0" {
		return rpcErrorMessage(id, InvalidRequest, `Invalid Request: jsonrpc must be "2.0"`, nil)
	}
	if method, _ := obj.Get("method"); method == nil || method == "" {
		return rpcErrorMessage(id, InvalidRequest, "Invalid Request: method must be a non-empty string", nil)
	} else if _, isString := method.(string); !isString {
		return rpcErrorMessage(id, InvalidRequest, "Invalid Request: method must be a non-empty string", nil)
	}
	if params, has := obj.Get("params"); has {
		if _, isObj := params.(jsonx.Obj); !isObj {
			return rpcErrorMessage(id, InvalidRequest, "Invalid Request: params must be an object", nil)
		}
	}
	if hasID {
		switch idRaw.(type) {
		case string, jsonx.Null, interface{ Float64() (float64, error) }:
		default:
			return rpcErrorMessage(nil, InvalidRequest, "Invalid Request: id must be a string, number, or null", nil)
		}
	}
	return nil
}

func validateProtocolVersion(header string, msg rpcMessage) jsonx.Obj {
	if header == "" {
		return rpcErrorMessage(msg.id, HeaderMismatch, "Header mismatch: MCP-Protocol-Version header is required", nil)
	}
	if meta, ok := msg.params.Get("_meta"); ok {
		if metaObj, ok := meta.(jsonx.Obj); ok {
			if version, ok := metaObj.Get(protocolVersionMeta); ok {
				if s, isString := version.(string); isString && s != header {
					return rpcErrorMessage(msg.id, HeaderMismatch, fmt.Sprintf("Header mismatch: MCP-Protocol-Version header '%s' does not match _meta value '%s'", header, s), nil)
				}
			}
		}
	}
	for _, v := range httpSupportedVersions {
		if v == header {
			return nil
		}
	}
	return rpcErrorMessage(msg.id, UnsupportedProto, "Unsupported protocol version", jsonx.Obj{{Key: "supported", Value: httpSupportedVersions}, {Key: "requested", Value: header}})
}

func validateRoutingHeaders(methodHeader, nameHeader string, msg rpcMessage) jsonx.Obj {
	if methodHeader == "" || methodHeader != msg.method {
		return rpcErrorMessage(msg.id, HeaderMismatch, "Header mismatch: Mcp-Method must match the JSON-RPC method", nil)
	}
	field := "name"
	if msg.method == "resources/read" {
		field = "uri"
	}
	if msg.method == "tools/call" || msg.method == "resources/read" || msg.method == "prompts/get" {
		expected, _ := msg.params.Get(field)
		expectedName, isString := expected.(string)
		decoded, valid := "", false
		if nameHeader != "" {
			decoded, valid = decodeMcpName(nameHeader)
		}
		if !isString || !valid || decoded != expectedName {
			return rpcErrorMessage(msg.id, HeaderMismatch, "Header mismatch: Mcp-Name must match params."+field, nil)
		}
	}
	return nil
}

func writeRPC(w http.ResponseWriter, status int, payload jsonx.Obj) {
	data, _ := jsonx.Marshal(payload)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(data)
}

// NewHTTPHandler is the stateless Streamable-HTTP MCP endpoint at /mcp.
func NewHTTPHandler(o HTTPOptions) http.Handler {
	o.Transport = "http"
	h := NewHandlers(o.Options)
	allowed := o.AllowedOrigins
	if allowed == nil {
		allowed = netguard.DefaultAllowedOrigins()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		writeRPC(w, http.StatusOK, jsonx.Obj{
			{Key: "name", Value: "diffstudy"}, {Key: "version", Value: update.Version}, {Key: "protocolVersion", Value: HTTPProtocolVersion},
			{Key: "transport", Value: "streamable-http (stateless)"}, {Key: "endpoint", Value: "/mcp"},
		})
	})
	mux.HandleFunc("GET /mcp", func(w http.ResponseWriter, r *http.Request) {
		writeRPC(w, http.StatusMethodNotAllowed, rpcErrorMessage(nil, InvalidRequest, "This is a stateless MCP endpoint. Send JSON-RPC requests via POST /mcp.", nil))
	})
	mux.HandleFunc("POST /mcp", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("MCP-Protocol-Version", HTTPProtocolVersion)
		body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
		if err != nil {
			writeRPC(w, http.StatusBadRequest, rpcErrorMessage(nil, ParseError, "Parse error: invalid JSON", nil))
			return
		}
		decoded, err := jsonx.DecodeOrdered(body)
		if err != nil {
			writeRPC(w, http.StatusBadRequest, rpcErrorMessage(nil, ParseError, "Parse error: invalid JSON", nil))
			return
		}
		if _, isArray := decoded.([]any); isArray {
			writeRPC(w, http.StatusBadRequest, rpcErrorMessage(nil, InvalidRequest, "Invalid Request: JSON-RPC batches are not supported", nil))
			return
		}
		obj, isObj := decoded.(jsonx.Obj)
		if !isObj {
			writeRPC(w, http.StatusBadRequest, rpcErrorMessage(nil, InvalidRequest, "Invalid Request: expected a JSON object", nil))
			return
		}
		if _, hasID := obj.Get("id"); !hasID {
			// Notifications get no response body.
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if invalid := validateRequest(obj); invalid != nil {
			writeRPC(w, http.StatusBadRequest, invalid)
			return
		}
		msg, _ := parseMessage(body)
		if msg.params == nil {
			msg.params = jsonx.Obj{}
		}
		if mismatch := validateProtocolVersion(r.Header.Get("MCP-Protocol-Version"), msg); mismatch != nil {
			writeRPC(w, http.StatusBadRequest, mismatch)
			return
		}
		if mismatch := validateRoutingHeaders(r.Header.Get("Mcp-Method"), r.Header.Get("Mcp-Name"), msg); mismatch != nil {
			writeRPC(w, http.StatusBadRequest, mismatch)
			return
		}
		response, status := h.dispatchHTTP(msg)
		writeRPC(w, status, response)
	})

	// Origin validation is mandatory for Streamable HTTP: without it any page
	// the user visits could reach this server via DNS rebinding.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if !netguard.IsOriginAllowed(origin, allowed) {
			writeRPC(w, http.StatusForbidden, rpcErrorMessage(nil, InvalidRequest, fmt.Sprintf("Forbidden: origin '%s' is not allowed", origin), nil))
			return
		}
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
		}
		w.Header().Set("Access-Control-Expose-Headers", "MCP-Protocol-Version")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "POST,GET,OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type,MCP-Protocol-Version,Mcp-Method,Mcp-Name,Authorization")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// ServeHTTP runs the stateless HTTP MCP server, trying the next port when one is taken.
func ServeHTTP(port int, o Options) error {
	if port == 0 {
		port = 3333
	}
	host := netguard.ResolveBindHost("")
	cfg := config.LoadConfig()
	if cfg.Err != nil {
		return cfg.Err
	}
	if err := netguard.AssertHarnessNotExposed(host, string(cfg.Provider), cfg.UseCLI); err != nil {
		return err
	}
	var listener net.Listener
	current := port
	for attempt := 0; attempt < 10; attempt++ {
		l, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(current)))
		if err == nil {
			listener = l
			break
		}
		if !strings.Contains(err.Error(), "address already in use") {
			return err
		}
		fmt.Fprintf(os.Stderr, "Port %d is in use, trying %d...\n", current, current+1)
		current++
	}
	if listener == nil {
		return fmt.Errorf("Could not find an open port after 10 attempts.")
	}
	fmt.Fprintf(os.Stderr, "DiffStudy MCP (stateless HTTP, spec %s) running at http://%s:%d/mcp\n", HTTPProtocolVersion, host, current)
	return http.Serve(listener, NewHTTPHandler(HTTPOptions{Options: o}))
}
