// Package jsonx has an insertion-ordered JSON object, so Go output lists keys
// in the same order as the TypeScript build (JSON.stringify keeps insertion
// order; Go maps sort keys).
package jsonx

import (
	"bytes"
	"encoding/json"
	"reflect"
)

// Field is one key and value of an Obj.
type Field struct {
	Key   string
	Value any
}

// Obj is a JSON object that keeps insertion order. Nil values are left out
// when it is marshaled, like `undefined` in JSON.stringify.
type Obj []Field

// Set adds or replaces a key, keeping the first position of a replaced key.
func (o Obj) Set(key string, value any) Obj {
	for i := range o {
		if o[i].Key == key {
			o[i].Value = value
			return o
		}
	}
	return append(o, Field{key, value})
}

// Opt sets key only when value is not "" (an optional string field).
func (o Obj) Opt(key string, value string) Obj {
	if value == "" {
		return o
	}
	return o.Set(key, value)
}

// Merge appends every field of other, replacing keys already present.
func (o Obj) Merge(other Obj) Obj {
	for _, f := range other {
		o = o.Set(f.Key, f.Value)
	}
	return o
}

// Get returns the value for key.
func (o Obj) Get(key string) (any, bool) {
	for _, f := range o {
		if f.Key == key {
			return f.Value, true
		}
	}
	return nil, false
}

// IsNil is true for nil and typed nil pointers, maps, slices and interfaces.
func IsNil(value any) bool {
	if value == nil {
		return true
	}
	v := reflect.ValueOf(value)
	switch v.Kind() {
	case reflect.Pointer, reflect.Map, reflect.Slice, reflect.Interface, reflect.Func:
		return v.IsNil()
	}
	return false
}

// MarshalJSON writes the fields in order, skipping nil values.
func (o Obj) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteByte('{')
	first := true
	for _, f := range o {
		if IsNil(f.Value) {
			continue
		}
		value, err := Marshal(f.Value)
		if err != nil {
			return nil, err
		}
		if !first {
			buf.WriteByte(',')
		}
		first = false
		key, _ := Marshal(f.Key)
		buf.Write(key)
		buf.WriteByte(':')
		buf.Write(value)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// Marshal is json.Marshal without HTML escaping, like JSON.stringify.
func Marshal(value any) ([]byte, error) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// Stringify is JSON.stringify(value): compact, unescaped HTML.
func Stringify(value any) string {
	data, err := Marshal(value)
	if err != nil {
		return "null"
	}
	return string(data)
}

// Indent is JSON.stringify(value, null, 2).
func Indent(value any) string {
	data, err := Marshal(value)
	if err != nil {
		return "null"
	}
	var buf bytes.Buffer
	if err := json.Indent(&buf, data, "", "  "); err != nil {
		return string(data)
	}
	return buf.String()
}

// Null is an explicit JSON null inside an Obj (plain nil values are left out).
type Null struct{}

// MarshalJSON writes null.
func (Null) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

// DecodeOrdered decodes JSON keeping object key order: objects become Obj,
// arrays []any, numbers json.Number, and null Null{}.
func DecodeOrdered(data []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	value, err := decodeValue(decoder)
	if err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err == nil {
		return nil, &json.SyntaxError{Offset: decoder.InputOffset()}
	}
	return value, nil
}

func decodeValue(decoder *json.Decoder) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch t := token.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := Obj{}
			for decoder.More() {
				keyToken, err := decoder.Token()
				if err != nil {
					return nil, err
				}
				key, _ := keyToken.(string)
				value, err := decodeValue(decoder)
				if err != nil {
					return nil, err
				}
				obj = obj.Set(key, value)
			}
			if _, err := decoder.Token(); err != nil {
				return nil, err
			}
			return obj, nil
		case '[':
			list := []any{}
			for decoder.More() {
				value, err := decodeValue(decoder)
				if err != nil {
					return nil, err
				}
				list = append(list, value)
			}
			if _, err := decoder.Token(); err != nil {
				return nil, err
			}
			return list, nil
		}
	case nil:
		return Null{}, nil
	}
	return token, nil
}

// Delete removes a key.
func (o Obj) Delete(key string) Obj {
	for i := range o {
		if o[i].Key == key {
			return append(o[:i:i], o[i+1:]...)
		}
	}
	return o
}

// Unmarshal is json.Unmarshal, re-exported so callers need one import.
func Unmarshal(data []byte, value any) error { return json.Unmarshal(data, value) }
