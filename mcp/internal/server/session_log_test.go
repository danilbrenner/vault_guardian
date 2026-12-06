package server

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

func TestSessionFailureLogsUninitializedCall(t *testing.T) {
	logs, spans := serveSessionFailure(t, nil, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"secret-tool"}}`)
	assertCommunicationLog(t, logs, spans, "secret-tool")
	if !strings.Contains(logs, "method=tools/call") {
		t.Fatalf("log = %q", logs)
	}
}

func TestSessionFailureLogsMissingSession(t *testing.T) {
	secret := "secret-session-id"
	logs, spans := serveSessionFailure(t, map[string]string{"Mcp-Session-Id": secret}, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_items"}}`)
	assertCommunicationLog(t, logs, spans, secret)
	if !strings.Contains(logs, "status=404") || strings.Contains(logs, "list_items") {
		t.Fatalf("log = %q", logs)
	}
}

func TestSessionFailureIgnoresOrdinaryResponses(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"name":"session not found"}`))
	})
	handler := observeSessionFailures(logger, next)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/mcp", nil))
	if logs.Len() != 0 {
		t.Fatalf("log = %q", logs.String())
	}
}

func TestSessionFailureLogsHTTPErrorWithoutBody(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "secret-session-id", http.StatusBadGateway)
	})
	observeSessionFailures(logger, next).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/mcp", nil))
	if !strings.Contains(logs.String(), "mcp: communication failed") || !strings.Contains(logs.String(), "status=502") || strings.Contains(logs.String(), "secret-session-id") {
		t.Fatalf("log = %q", logs.String())
	}
}

func serveSessionFailure(t *testing.T, headers map[string]string, body string) (string, tracetest.SpanStubs) {
	t.Helper()
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		if err := provider.Shutdown(context.Background()); err != nil {
			t.Errorf("shutdown provider: %v", err)
		}
	})

	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	sdkLogger := slog.New(slog.DiscardHandler)
	mcpServer := New(sdkLogger, nil)
	inner := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server {
		return mcpServer
	}, &mcp.StreamableHTTPOptions{Logger: sdkLogger})
	handler := observeSessionFailures(logger, inner)

	req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("traceparent", "00-"+testTraceID+"-0123456789abcdef-01")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if logs.Len() == 0 {
		t.Fatalf("no log; status=%d body=%q", rec.Code, rec.Body.String())
	}
	return logs.String(), exporter.GetSpans()
}

const testTraceID = "0123456789abcdef0123456789abcdef"

func assertCommunicationLog(t *testing.T, logs string, spans tracetest.SpanStubs, secret string) {
	t.Helper()
	if !strings.Contains(logs, "mcp: communication failed") || !strings.Contains(logs, "trace_id="+testTraceID) || strings.Contains(logs, secret) {
		t.Fatalf("log = %q", logs)
	}
	if len(spans) != 1 {
		t.Fatalf("spans = %d, want 1", len(spans))
	}
	span := spans[0]
	if span.Name != "mcp.session" || span.Status.Code != codes.Error || span.Status.Description != "MCP communication failed" {
		t.Fatalf("span status = %#v", span.Status)
	}
	if span.SpanContext.TraceID().String() != testTraceID {
		t.Fatalf("trace id = %s", span.SpanContext.TraceID())
	}
	if len(span.Attributes) != 0 || len(span.Events) != 0 || strings.Contains(span.Status.Description, secret) {
		t.Fatalf("span recorded content: attributes=%v events=%v", span.Attributes, span.Events)
	}
}
