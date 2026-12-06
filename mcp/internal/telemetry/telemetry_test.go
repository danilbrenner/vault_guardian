package telemetry

import (
	"context"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

func TestMCPSpansHaveNoAttributesOrEvents(t *testing.T) {
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		if err := provider.Shutdown(context.Background()); err != nil {
			t.Errorf("shutdown provider: %v", err)
		}
	})

	ctx, serve := StartServe(context.Background())
	serve.End()
	_, refresh := StartVaultRefresh(ctx)
	refresh.End()

	spans := exporter.GetSpans()
	if len(spans) != 2 {
		t.Fatalf("spans = %d, want 2", len(spans))
	}
	if spans[0].Name != "mcp.serve" || spans[1].Name != "vault.refresh" {
		t.Fatalf("span names = %q, %q", spans[0].Name, spans[1].Name)
	}
	for _, span := range spans {
		if len(span.Attributes) != 0 || len(span.Events) != 0 {
			t.Errorf("span %q recorded content: attributes=%v events=%v", span.Name, span.Attributes, span.Events)
		}
	}
}

func TestRecordCommunicationFailureHasNoAttributesOrEvents(t *testing.T) {
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		if err := provider.Shutdown(context.Background()); err != nil {
			t.Errorf("shutdown provider: %v", err)
		}
	})

	if RecordCommunicationFailure(context.Background()) == "" {
		t.Fatal("missing trace id")
	}
	spans := exporter.GetSpans()
	if len(spans) != 1 {
		t.Fatalf("spans = %d, want 1", len(spans))
	}
	span := spans[0]
	if span.Name != "mcp.session" || span.Status.Code != codes.Error || span.Status.Description != "MCP communication failed" {
		t.Fatalf("span = %#v", span)
	}
	if len(span.Attributes) != 0 || len(span.Events) != 0 {
		t.Fatalf("span recorded content: attributes=%v events=%v", span.Attributes, span.Events)
	}
}

func TestTraceEndpointAddsOTLPTracePath(t *testing.T) {
	got, err := traceEndpoint("https://collector.example/otlp/")
	if err != nil {
		t.Fatalf("traceEndpoint: %v", err)
	}
	if got != "https://collector.example/otlp/v1/traces" {
		t.Fatalf("traceEndpoint = %q", got)
	}
	got, err = traceEndpoint("https://collector.example/v1/traces/")
	if err != nil {
		t.Fatalf("traceEndpoint with path: %v", err)
	}
	if got != "https://collector.example/v1/traces" {
		t.Fatalf("traceEndpoint with path = %q", got)
	}
}

func TestTraceEndpointRejectsCredentialsAndQuery(t *testing.T) {
	for _, endpoint := range []string{
		"https://user:secret@collector.example",
		"https://collector.example?token=secret",
		"file:///tmp/traces",
	} {
		if _, err := traceEndpoint(endpoint); err == nil {
			t.Errorf("traceEndpoint(%q) succeeded, want error", endpoint)
		}
	}
}
