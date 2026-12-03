package mcp

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"

	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/update"
)

// LatestProtocolVersion and SupportedProtocolVersions mirror the MCP SDK's
// stdio negotiation: echo a supported requested version, else answer with the latest.
const LatestProtocolVersion = "2025-11-25"

var SupportedProtocolVersions = []string{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"}

func serverInfo() jsonx.Obj {
	return jsonx.Obj{{Key: "name", Value: "diffstudy"}, {Key: "version", Value: update.Version}}
}

type rpcMessage struct {
	id        any
	hasID     bool
	method    string
	params    jsonx.Obj
	hasMethod bool
}

func parseMessage(line []byte) (rpcMessage, error) {
	decoded, err := jsonx.DecodeOrdered(line)
	if err != nil {
		return rpcMessage{}, err
	}
	obj, ok := decoded.(jsonx.Obj)
	if !ok {
		return rpcMessage{}, errors.New("expected a JSON object")
	}
	msg := rpcMessage{}
	if id, ok := obj.Get("id"); ok {
		msg.hasID = true
		if _, isNull := id.(jsonx.Null); !isNull {
			msg.id = id
		}
	}
	if method, ok := obj.Get("method"); ok {
		msg.method, msg.hasMethod = method.(string)
	}
	if params, ok := obj.Get("params"); ok {
		msg.params, _ = params.(jsonx.Obj)
	}
	return msg, nil
}

func paramString(params jsonx.Obj, key string) string {
	value, _ := params.Get(key)
	s, _ := value.(string)
	return s
}

func rpcResultMessage(id any, result jsonx.Obj) jsonx.Obj {
	return jsonx.Obj{{Key: "jsonrpc", Value: "2.0"}, {Key: "id", Value: idValue(id)}, {Key: "result", Value: result}}
}

func rpcErrorMessage(id any, code int, message string, data any) jsonx.Obj {
	e := jsonx.Obj{{Key: "code", Value: code}, {Key: "message", Value: message}}
	if data != nil {
		e = e.Set("data", data)
	}
	return jsonx.Obj{{Key: "jsonrpc", Value: "2.0"}, {Key: "id", Value: idValue(id)}, {Key: "error", Value: e}}
}

func idValue(id any) any {
	if id == nil {
		return jsonx.Null{}
	}
	return id
}

func supported(version string) bool {
	for _, v := range SupportedProtocolVersions {
		if v == version {
			return true
		}
	}
	return false
}

func errorCode(err error) (int, string) {
	var pe *ProtocolError
	if errors.As(err, &pe) {
		return pe.Code, pe.Message
	}
	return InternalError, err.Error()
}

// handleStdio answers one stdio request.
func (h *Handlers) handleStdio(msg rpcMessage, notify func(jsonx.Obj)) jsonx.Obj {
	params := msg.params
	switch msg.method {
	case "initialize":
		version := paramString(params, "protocolVersion")
		if !supported(version) {
			version = LatestProtocolVersion
		}
		empty := jsonx.Obj{}
		return rpcResultMessage(msg.id, jsonx.Obj{
			{Key: "protocolVersion", Value: version},
			{Key: "capabilities", Value: jsonx.Obj{{Key: "tools", Value: empty}, {Key: "resources", Value: empty}, {Key: "prompts", Value: empty}}},
			{Key: "serverInfo", Value: serverInfo()},
			{Key: "instructions", Value: Instructions()},
		})
	case "ping":
		return rpcResultMessage(msg.id, jsonx.Obj{})
	case "tools/list":
		return rpcResultMessage(msg.id, h.ListTools())
	case "tools/call":
		name := paramString(params, "name")
		if name == "" {
			return rpcErrorMessage(msg.id, InvalidParams, "Invalid params: tool name is required", nil)
		}
		arguments, _ := params.Get("arguments")
		var context CallContext
		if meta, ok := params.Get("_meta"); ok {
			if metaObj, ok := meta.(jsonx.Obj); ok {
				if token, ok := metaObj.Get("progressToken"); ok {
					context.OnProgress = func(progress, total int, message string) {
						notify(jsonx.Obj{
							{Key: "jsonrpc", Value: "2.0"},
							{Key: "method", Value: "notifications/progress"},
							{Key: "params", Value: jsonx.Obj{{Key: "progressToken", Value: token}, {Key: "progress", Value: progress}, {Key: "total", Value: total}, {Key: "message", Value: message}}},
						})
					}
				}
			}
		}
		result, err := h.CallTool(name, arguments, context)
		if err != nil {
			code, message := errorCode(err)
			return rpcErrorMessage(msg.id, code, message, nil)
		}
		return rpcResultMessage(msg.id, result)
	case "resources/list":
		return rpcResultMessage(msg.id, h.ListResources())
	case "resources/templates/list":
		return rpcResultMessage(msg.id, h.ListResourceTemplates())
	case "resources/read":
		uri := paramString(params, "uri")
		if uri == "" {
			return rpcErrorMessage(msg.id, InvalidParams, "Invalid params: resource uri is required", nil)
		}
		result, err := h.ReadResource(uri)
		if err != nil {
			code, message := errorCode(err)
			return rpcErrorMessage(msg.id, code, message, nil)
		}
		return rpcResultMessage(msg.id, result)
	case "prompts/list":
		return rpcResultMessage(msg.id, h.ListPrompts())
	case "prompts/get":
		name := paramString(params, "name")
		if name == "" {
			return rpcErrorMessage(msg.id, InvalidParams, "Invalid params: prompt name is required", nil)
		}
		result, err := h.GetPrompt(name, promptArguments(params))
		if err != nil {
			code, message := errorCode(err)
			return rpcErrorMessage(msg.id, code, message, nil)
		}
		return rpcResultMessage(msg.id, result)
	}
	return rpcErrorMessage(msg.id, MethodNotFound, "Method not found", nil)
}

// promptArguments are prompt arguments as strings, like the TypeScript server.
func promptArguments(params jsonx.Obj) map[string]any {
	raw, _ := params.Get("arguments")
	obj, ok := raw.(jsonx.Obj)
	if !ok {
		return nil
	}
	out := map[string]any{}
	for _, field := range obj {
		switch v := field.Value.(type) {
		case string:
			out[field.Key] = v
		case jsonx.Null:
			out[field.Key] = "null"
		default:
			text := jsonx.Stringify(v)
			out[field.Key] = text
		}
	}
	return out
}

// ServeStdio runs the server over newline-delimited JSON-RPC on in and out.
func ServeStdio(h *Handlers, in io.Reader, out io.Writer) error {
	var writeMu sync.Mutex
	write := func(message jsonx.Obj) {
		data, err := jsonx.Marshal(message)
		if err != nil {
			return
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		out.Write(append(data, '\n'))
	}
	var pending sync.WaitGroup
	reader := bufio.NewReaderSize(in, 1<<20)
	for {
		line, err := reader.ReadBytes('\n')
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			msg, parseErr := parseMessage(trimmed)
			switch {
			case parseErr != nil:
				fmt.Fprintf(os.Stderr, "DiffStudy MCP: ignored a message that is not JSON-RPC: %v\n", parseErr)
			case msg.hasMethod && msg.hasID:
				pending.Add(1)
				go func() {
					defer pending.Done()
					write(h.handleStdio(msg, write))
				}()
			}
			// Notifications and responses need no answer.
		}
		if err != nil {
			pending.Wait()
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

// Serve runs the MCP server on stdin and stdout.
func Serve(o Options) error {
	o.Transport = "stdio"
	h := NewHandlers(o)
	fmt.Fprintln(os.Stderr, "DiffStudy MCP server running on stdio")
	return ServeStdio(h, os.Stdin, os.Stdout)
}
