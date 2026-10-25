-- The single household. Users are added to it automatically on their first API
-- call (see src/lib/auth.ts), so no Cognito IDs need to be known up front.
INSERT INTO households (name)
SELECT 'Household'
WHERE NOT EXISTS (SELECT 1 FROM households);
