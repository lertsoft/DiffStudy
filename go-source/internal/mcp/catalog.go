package mcp

import (
	_ "embed"
	"fmt"

	"diffstudy-go/internal/jsonx"
)

// catalog.json is generated from the TypeScript tool definitions by
// `bun run sync:go` (scripts/sync-go-mcp.ts), so both builds list the same
// tools, schemas and instructions.
//
//go:embed catalog.json
var catalogJSON []byte

type catalogData struct {
	instructions          string
	modelToolNotice       string
	tools                 []any
	toolNames             []string
	promptTargetArguments []any
	promptProjectArgument any
}

var catalog = loadCatalog()

func loadCatalog() catalogData {
	decoded, err := jsonx.DecodeOrdered(catalogJSON)
	if err != nil {
		panic(fmt.Sprintf("mcp: bad catalog.json: %v", err))
	}
	root := decoded.(jsonx.Obj)
	get := func(key string) any {
		value, _ := root.Get(key)
		return value
	}
	c := catalogData{
		instructions:          get("instructions").(string),
		modelToolNotice:       get("modelToolNotice").(string),
		tools:                 get("tools").([]any),
		promptTargetArguments: get("promptTargetArguments").([]any),
		promptProjectArgument: get("promptProjectArgument"),
	}
	for _, tool := range c.tools {
		name, _ := tool.(jsonx.Obj).Get("name")
		c.toolNames = append(c.toolNames, name.(string))
	}
	return c
}

// Instructions is the server's `instructions` text.
func Instructions() string { return catalog.instructions }

// ToolNames lists every tool, in catalog order.
func ToolNames() []string { return append([]string(nil), catalog.toolNames...) }

func promptTargetArguments(includeProject bool) []any {
	args := append([]any(nil), catalog.promptTargetArguments...)
	if includeProject {
		args = append(args, catalog.promptProjectArgument)
	}
	return args
}
