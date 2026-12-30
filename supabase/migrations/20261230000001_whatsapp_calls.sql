-- Tabela de sinalizacao e historico de chamadas de voz WhatsApp (Cloud API + WebRTC)
create table if not exists whatsapp_calls (
  id uuid primary key default gen_random_uuid(),
  barbershop_id uuid not null references barbershops(id) on delete cascade,
  conversation_id uuid references conversations(id) on delete set null,
  call_id text not null unique,
  from_whatsapp text not null,
  caller_name text,
  direction text not null default 'inbound' check (direction in ('inbound', 'outbound')),
  status text not null default 'ringing' check (status in ('ringing', 'accepted', 'rejected', 'ended', 'missed')),
  sdp_offer text,
  sdp_answer text,
  started_at timestamptz default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz default now()
);

-- RLS
alter table whatsapp_calls enable row level security;

drop policy if exists "owner access whatsapp_calls" on whatsapp_calls;
create policy "owner access whatsapp_calls" on whatsapp_calls for all
  using (barbershop_id in (select barbershop_id from users where id = auth.uid()));

-- Indices
create index if not exists idx_whatsapp_calls_barbershop_status
  on whatsapp_calls (barbershop_id, status, created_at desc);

create index if not exists idx_whatsapp_calls_conversation
  on whatsapp_calls (conversation_id, created_at desc);

-- Garante Realtime habilitado em whatsapp_calls, conversations e messages
do $$
begin
  begin
    alter publication supabase_realtime add table whatsapp_calls;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table conversations;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table messages;
  exception when duplicate_object then null;
  end;
end $$;
