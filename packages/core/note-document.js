/** Turn Note data back into Markdown. The counterpart of parseNote(). */
function scalar(value) {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function serializeNote(metadata, body) {
  const lines = ["---"];
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) continue;
    if (!Array.isArray(value)) lines.push(key + ": " + scalar(value));
    else if (value.length === 0) lines.push(key + ": []");
    else lines.push(key + ":", ...value.map(item => "  - " + scalar(item)));
  }
  lines.push("---", "", String(body).trim(), "");
  return lines.join("\n");
}

/** Append links, each with the writer's explanation of the relationship. */
export function addConnections(body, connections) {
  if (!connections.length) return body;
  const lines = connections.map(({ title, url, reason = "" }) => {
    const label = title.replace(/[\[\]\r\n]+/g, " ").trim() || "Note";
    const target = url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
    const why = reason.replace(/\s+/g, " ").trim();
    return "- [" + label + "](" + target + ")" + (why ? " — " + why : "");
  });
  const heading = "## Connections";
  const text = body.trim();
  return text + (text.includes(heading) ? "\n" : "\n\n" + heading + "\n\n") + lines.join("\n");
}
