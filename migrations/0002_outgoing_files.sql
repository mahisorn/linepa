-- Files the bot uploads for a room (direction 'out') are stored like files people send in ('in').
ALTER TABLE files ADD COLUMN direction TEXT NOT NULL DEFAULT 'in' CHECK (direction IN ('in','out'));
