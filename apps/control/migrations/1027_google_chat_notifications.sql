-- 1027: Google Chat as a notification channel type (spec 15.2).

ALTER TABLE notification_channel DROP CONSTRAINT notification_channel_type_check;
ALTER TABLE notification_channel ADD CONSTRAINT notification_channel_type_check
  CHECK (type IN ('slack', 'telegram', 'discord', 'lark', 'teams', 'google-chat', 'email', 'resend',
                  'gotify', 'ntfy', 'mattermost', 'pushover', 'webhook'));
