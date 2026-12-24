-- Per-company single sign-on (step 7, prompt 6).
--
-- Links one company's OIDC identity provider to its organization, so staff who
-- sign in through it land in that company with the member role.
--
-- Runs after 0001_auth.sql, so user, session, organization and member already
-- exist. The connector app reads this table only; admins write it through the
-- signed-in /company-sso page (auth.api.registerSSOProvider with organizationId).

create table "ssoProvider" (
	"id" text not null primary key,
	"issuer" text not null,
	"oidcConfig" text,
	"samlConfig" text,
	"userId" text not null references "user" ("id") on delete cascade,
	"providerId" text not null unique,
	"organizationId" text,
	"domain" text not null
);
