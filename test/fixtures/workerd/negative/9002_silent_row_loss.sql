-- NEGATIVE FIXTURE (never in migrations/): a table rebuild that silently drops rows
-- (here: every user without a wallet), the failure mode of a careless 0011-style rebuild.
DELETE FROM account_identities WHERE user_id IN (SELECT id FROM users WHERE primary_wallet IS NULL);
DELETE FROM users WHERE primary_wallet IS NULL;
