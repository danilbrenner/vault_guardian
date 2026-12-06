// Package telemetry configures content-free OpenTelemetry traces.
package telemetry

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	apitrace "go.opentelemetry.io/otel/trace"
)

const endpointEnv = "OTEL_EXPORTER_OTLP_ENDPOINT"

func init() {
	otel.SetTextMapPropagator(propagation.TraceContext{})
}

// Setup installs a tracer provider. It does not create an exporter unless an
// OTLP endpoint is configured.
func Setup(ctx context.Context) (*sdktrace.TracerProvider, error) {
	otel.SetErrorHandler(otel.ErrorHandlerFunc(func(error) {}))

	options := make([]sdktrace.TracerProviderOption, 0, 1)
	if endpoint := strings.TrimSpace(os.Getenv(endpointEnv)); endpoint != "" {
		traceURL, err := traceEndpoint(endpoint)
		if err != nil {
			return nil, err
		}
		exporter, err := otlptracehttp.New(ctx, otlptracehttp.WithEndpointURL(traceURL))
		if err != nil {
			return nil, errors.New("telemetry: could not configure OTLP exporter")
		}
		options = append(options, sdktrace.WithBatcher(exporter))
	}

	provider := sdktrace.NewTracerProvider(options...)
	otel.SetTracerProvider(provider)
	return provider, nil
}

// StartServe starts a static-name span for the MCP server lifecycle.
func StartServe(ctx context.Context) (context.Context, apitrace.Span) {
	return otel.Tracer("vault-guardian/mcp").Start(ctx, "mcp.serve")
}

// StartVaultRefresh starts a static-name span for a vault refresh.
func StartVaultRefresh(ctx context.Context) (context.Context, apitrace.Span) {
	return otel.Tracer("vault-guardian/mcp").Start(ctx, "vault.refresh")
}

// RecordCommunicationFailure records a content-free error span for a failed MCP exchange.
// It returns the trace id when the span has one, so the log can join the agent.
func RecordCommunicationFailure(ctx context.Context) string {
	_, span := otel.Tracer("vault-guardian/mcp").Start(ctx, "mcp.session")
	span.SetStatus(codes.Error, "MCP communication failed")
	defer span.End()
	sc := span.SpanContext()
	if !sc.HasTraceID() {
		return ""
	}
	return sc.TraceID().String()
}

func traceEndpoint(endpoint string) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New("telemetry: OTLP endpoint must be an absolute HTTP(S) URL without credentials, query, or fragment")
	}
	path := strings.TrimRight(parsed.Path, "/")
	if !strings.HasSuffix(path, "/v1/traces") {
		path += "/v1/traces"
	}
	parsed.Path = path
	parsed.RawPath = ""
	return parsed.String(), nil
}
