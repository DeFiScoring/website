-- 0088 a model change is reviewed and promoted by another person (#117, #185).
-- Slot announced on #200 (0087 is claimed there). Exercised by test/model-people.mjs.
--
-- Reviews and promotions name roles, and one person can hold two roles. This
-- table keeps, apart from the public records, an opaque reference to the
-- person behind each step, in the form of 0065: never a name or an account id.
-- Once a version has an author here, its review and its promotion need a
-- person, and not the author. A version without one behaves as before, until
-- the governance cutover (0045): a version created since then needs one.
--
-- Additive: one table and its triggers. No stored row changes.
CREATE TABLE IF NOT EXISTS model_version_people (
  version_id  TEXT NOT NULL REFERENCES model_versions(version_id),
  act         TEXT NOT NULL CHECK (act IN ('author', 'review', 'promote')),
  person_ref  TEXT NOT NULL CHECK (person_ref GLOB 'sha256:*' AND length(person_ref) = 71 AND substr(person_ref, 8) NOT GLOB '*[^0-9a-f]*'),
  at          TEXT NOT NULL,
  PRIMARY KEY (version_id, act, person_ref, at)
);
CREATE TRIGGER IF NOT EXISTS model_version_people_no_update BEFORE UPDATE ON model_version_people
  BEGIN SELECT RAISE(ABORT, 'model_version_people is append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_version_people_no_delete BEFORE DELETE ON model_version_people
  BEGIN SELECT RAISE(ABORT, 'model_version_people is append-only'); END;

CREATE TRIGGER IF NOT EXISTS model_version_people_separate BEFORE INSERT ON model_version_people
WHEN (NEW.act <> 'author' AND NOT EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author'))
  OR (NEW.act <> 'author' AND EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author' AND person_ref = NEW.person_ref))
  OR (NEW.act = 'author' AND EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id))
BEGIN SELECT RAISE(ABORT, 'model_version_people: the author may not review or promote, and is recorded first and once'); END;

-- The person is written in the same batch, before the decision it belongs to.
CREATE TRIGGER IF NOT EXISTS model_change_reviews_person BEFORE INSERT ON model_change_reviews
WHEN EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author')
 AND NOT EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'review' AND at = NEW.at)
BEGIN SELECT RAISE(ABORT, 'model_change_reviews: this version needs a reviewer who is not its author'); END;
CREATE TRIGGER IF NOT EXISTS model_promotions_person BEFORE INSERT ON model_promotions
WHEN EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author')
 AND NOT EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'promote' AND at = NEW.at)
BEGIN SELECT RAISE(ABORT, 'model_promotions: this version needs a promoter who is not its author'); END;
-- Every other way to make such a version active, the first one of a family
-- included. A rollback restores a version that was promoted before.
CREATE TRIGGER IF NOT EXISTS model_transitions_person BEFORE INSERT ON model_transitions
WHEN NEW.to_state = 'active' AND EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author')
 AND NOT EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'promote')
BEGIN SELECT RAISE(ABORT, 'model_transitions: this version needs a promoter who is not its author'); END;

-- From the recorded cutover on, leaving the author out is not a way around the
-- rules above. The legacy models go from draft to active and are not affected.
CREATE TRIGGER IF NOT EXISTS model_promotions_author_known BEFORE INSERT ON model_promotions
WHEN EXISTS (SELECT 1 FROM model_versions v JOIN model_governance_cutover c
             WHERE v.version_id = NEW.version_id AND COALESCE(julianday(v.created_at) < julianday(c.cutover_at), 0) = 0)
 AND NOT EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author')
BEGIN SELECT RAISE(ABORT, 'model_promotions: after the governance cutover a version needs a recorded author'); END;
CREATE TRIGGER IF NOT EXISTS model_transitions_author_known BEFORE INSERT ON model_transitions
WHEN NEW.from_state = 'canary' AND NEW.to_state = 'active'
 AND EXISTS (SELECT 1 FROM model_versions v JOIN model_governance_cutover c
             WHERE v.version_id = NEW.version_id AND COALESCE(julianday(v.created_at) < julianday(c.cutover_at), 0) = 0)
 AND NOT EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author')
BEGIN SELECT RAISE(ABORT, 'model_transitions: after the governance cutover a version needs a recorded author'); END;

-- A validation (0065) names its author itself. It has to be the recorded one:
-- otherwise the author could name somebody else there and validate the version.
CREATE TRIGGER IF NOT EXISTS model_validations_author BEFORE INSERT ON model_validations
WHEN EXISTS (SELECT 1 FROM model_version_people WHERE version_id = NEW.version_id AND act = 'author' AND person_ref <> NEW.author_ref)
BEGIN SELECT RAISE(ABORT, 'model_validations: author_ref is not the recorded author of this version'); END;

-- 0065 stores two role names too, and came after the list of 0078.
CREATE TRIGGER IF NOT EXISTS model_validations_role_name BEFORE INSERT ON model_validations
WHEN (NEW.author_role IS NOT NULL AND (length(NEW.author_role) > 48 OR NEW.author_role NOT GLOB '[a-z]*' OR NEW.author_role GLOB '*[^a-z0-9_]*'))
  OR (NEW.validator_role IS NOT NULL AND (length(NEW.validator_role) > 48 OR NEW.validator_role NOT GLOB '[a-z]*' OR NEW.validator_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_validations: the actor must be a role name, never a person'); END;
