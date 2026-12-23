-- The AI an AI 指令 conversation started with (ADR 0008): the primary AI 設定 named then (`ai_provider`), kept for every
-- turn of it, so changing the setting affects new conversations only. The conversations so far were all Claude's, and
-- code deployed before this migration writes none: both read as Claude. No CHECK: the providers are the code's list
-- (src/ai/providers.ts), and a conversation naming one no longer offered fails its next turn instead.
ALTER TABLE command_conversations ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude';
