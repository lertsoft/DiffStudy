package jsonx

import (
	"encoding/json"
	"testing"
)

func TestObjKeepsOrderAndSkipsNil(t *testing.T) {
	var missing *string
	o := Obj{}.Set("b", 1).Set("a", "<x>").Opt("empty", "").Set("nil", missing).Set("null", Null{})
	o = o.Set("b", 2).Merge(Obj{{Key: "c", Value: []string{}}})
	if got := Stringify(o); got != `{"b":2,"a":"<x>","null":null,"c":[]}` {
		t.Fatalf("got %s", got)
	}
	if got := Stringify(o.Delete("a")); got != `{"b":2,"null":null,"c":[]}` {
		t.Fatalf("delete: %s", got)
	}
	if v, ok := o.Get("b"); !ok || v != 2 {
		t.Fatalf("get: %v %v", v, ok)
	}
}

func TestIndentMatchesJSONStringify(t *testing.T) {
	got := Indent(Obj{{Key: "html", Value: "<b>&</b>"}, {Key: "list", Value: []int{1}}})
	want := "{\n  \"html\": \"<b>&</b>\",\n  \"list\": [\n    1\n  ]\n}"
	if got != want {
		t.Fatalf("got %q", got)
	}
}

func TestDecodeOrderedRoundTrips(t *testing.T) {
	source := `{"z":1.50,"a":{"y":null,"x":[true,"s",{"k":12345678901234567890}]},"m":{}}`
	value, err := DecodeOrdered([]byte(source))
	if err != nil {
		t.Fatal(err)
	}
	obj, ok := value.(Obj)
	if !ok || obj[0].Key != "z" || obj[1].Key != "a" {
		t.Fatalf("decoded %#v", value)
	}
	if n, _ := obj.Get("z"); n != json.Number("1.50") {
		t.Fatalf("number %#v", n)
	}
	if got := Stringify(value); got != source {
		t.Fatalf("round trip:\n%s\n%s", got, source)
	}
	for _, bad := range []string{`{"a":1} {}`, `{"a":`, ``} {
		if _, err := DecodeOrdered([]byte(bad)); err == nil {
			t.Fatalf("%q decoded", bad)
		}
	}
}

func TestIsNil(t *testing.T) {
	var m map[string]int
	var s []int
	var e error
	for _, v := range []any{nil, m, s, e, (*int)(nil)} {
		if !IsNil(v) {
			t.Fatalf("%#v is not nil", v)
		}
	}
	for _, v := range []any{0, "", []int{}, map[string]int{}, Null{}} {
		if IsNil(v) {
			t.Fatalf("%#v is nil", v)
		}
	}
}
