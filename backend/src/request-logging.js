function errorFields(error) {
  const message = typeof error?.message === "string" ? error.message : "Unexpected error";
  return {
    errorName: typeof error?.name === "string" ? error.name.slice(0, 80) : "Error",
    errorMessage: message.slice(0, 240),
    errorStack: typeof error?.stack === "string" ? error.stack.split("\n").slice(0, 10).join("\n") : undefined
  };
}

export function logUnexpectedRequestError({ error, ...details }) {
  logOperationalError("unhandled_request_error", details, error);
}

export function logOperationalError(event, details = {}, error = null) {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    event,
    ...details,
    ...(error ? errorFields(error) : {})
  }));
}
