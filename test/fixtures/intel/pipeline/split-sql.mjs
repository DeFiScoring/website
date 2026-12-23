// Test only: splits a migration into statements. A trigger body (BEGIN … END;)
// stays in one piece; the migrations have no ";" inside a string (checked by
// executing them: a wrong split fails).
export const splitStatements = (sql) => sql.split("\n").map((l) => l.replace(/^\s*--.*$/, "").replace(/\s--\s.*$/, "")).join("\n")
  .match(/\s*(?:CREATE TRIGGER[\s\S]*?END;|[^;]+;)/g).map((s) => s.trim()).filter((s) => s && s !== ";");
