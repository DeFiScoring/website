// A validator for the JSON Schema subset docs/data-contracts/schemas/*.json
// use: type, required, properties, additionalProperties, enum, items,
// pattern, $defs and $ref (local only). Annotations such as description are
// ignored. Returns a list of errors; empty means valid.
export function makeValidator(schemaDoc) {
  const defs = schemaDoc.$defs || {};
  function validate(schema, v, at = "$", errs = []) {
    if (schema.$ref) {
      const name = schema.$ref.split("/").pop();
      if (!defs[name]) { errs.push(`${at}: unknown $ref ${schema.$ref}`); return errs; }
      return validate(defs[name], v, at, errs);
    }
    if (schema.type) {
      const types = [].concat(schema.type);
      const t = v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
      const ok = types.includes(t) || (t === "integer" && types.includes("number"));
      if (!ok) { errs.push(`${at}: ${t} not ${types}`); return errs; }
    }
    if (schema.enum && !schema.enum.includes(v)) errs.push(`${at}: ${JSON.stringify(v)} not in enum`);
    if (schema.pattern && typeof v === "string" && !new RegExp(schema.pattern).test(v)) errs.push(`${at}: ${v} !~ ${schema.pattern}`);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const k of schema.required || []) if (!(k in v)) errs.push(`${at}: missing ${k}`);
      for (const [k, s] of Object.entries(schema.properties || {})) if (k in v) validate(s, v[k], `${at}.${k}`, errs);
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(v)) if (!(k in (schema.properties || {}))) errs.push(`${at}: extra ${k}`);
      } else if (typeof schema.additionalProperties === "object") {
        for (const [k, x] of Object.entries(v)) if (!(k in (schema.properties || {}))) validate(schema.additionalProperties, x, `${at}.${k}`, errs);
      }
    }
    if (Array.isArray(v) && schema.items) v.forEach((x, i) => validate(schema.items, x, `${at}[${i}]`, errs));
    return errs;
  }
  return (defName, value) => validate({ $ref: `#/$defs/${defName}` }, value);
}
