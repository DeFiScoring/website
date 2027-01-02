// Who in an organization may do what with its Chain History account (#1883).
//
// PROPOSED. Finance sees money and never a key or what was asked. A developer
// works with keys and requests and never changes a limit. An action that is not
// listed here is refused for everyone.
export const ACTIONS = Object.freeze({
  see_coverage: ["owner", "developer", "finance"],
  see_spend: ["owner", "developer", "finance"],
  manage_keys: ["owner", "developer"],
  see_requests: ["owner", "developer"],
  set_budget: ["owner", "finance"],
  see_statement: ["owner", "finance"],
  manage_members: ["owner"],
});
export const ROLES = Object.freeze(["owner", "developer", "finance"]);
export const can = (member, action) => member?.state === "active" && Object.hasOwn(ACTIONS, action) && ACTIONS[action].includes(member.role);
