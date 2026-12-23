-- Lamparina: todo acesso às tabelas passa pelas funções abaixo (RLS sem políticas).
create table public.rooms (
  code text primary key,
  gm_key uuid not null default gen_random_uuid(),
  name text not null,
  scene jsonb not null default '{"grid":70,"ox":0,"oy":0,"showGrid":true,"fog":false,"shapes":[]}',
  created_at timestamptz not null default now()
);

create table public.tokens (
  id uuid primary key default gen_random_uuid(),
  room text not null references public.rooms(code) on delete cascade,
  name text not null default '',
  color text not null default '#e0a045',
  img text,
  x real not null default 0,
  y real not null default 0,
  size real not null default 1 check (size between 0.5 and 8),
  hidden boolean not null default false,
  hp int,
  hp_max int,
  init int,
  created_at timestamptz not null default now()
);
create index tokens_room_idx on public.tokens(room);

create table public.rolls (
  id bigint generated always as identity primary key,
  room text not null references public.rooms(code) on delete cascade,
  who text not null,
  formula text not null,
  dice int[] not null,
  total int not null,
  created_at timestamptz not null default now()
);
create index rolls_room_idx on public.rolls(room, id desc);

alter table public.rooms enable row level security;
alter table public.tokens enable row level security;
alter table public.rolls enable row level security;

create function public.create_room(p_name text) returns json
language plpgsql security definer set search_path = '' as $$
declare v_code text; v_key uuid;
begin
  v_code := substr(replace(gen_random_uuid()::text, '-', ''), 1, 10);
  insert into public.rooms(code, name)
  values (v_code, left(coalesce(nullif(trim(p_name), ''), 'Mesa'), 40))
  returning gm_key into v_key;
  return json_build_object('code', v_code, 'gm_key', v_key);
end $$;

create function public.get_state(p_code text, p_key uuid default null) returns json
language plpgsql security definer set search_path = '' as $$
declare r public.rooms; v_gm boolean;
begin
  select * into r from public.rooms where code = p_code;
  if not found then return null; end if;
  v_gm := coalesce(r.gm_key = p_key, false);
  return json_build_object(
    'name', r.name, 'scene', r.scene, 'gm', v_gm,
    'tokens', coalesce((select json_agg(t order by t.created_at) from public.tokens t
                        where t.room = p_code and (v_gm or not t.hidden)), '[]'::json),
    'rolls', coalesce((select json_agg(q order by q.id) from
                        (select * from public.rolls where room = p_code order by id desc limit 30) q), '[]'::json)
  );
end $$;

create function public.update_scene(p_code text, p_key uuid, p_patch jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.rooms set scene = scene || p_patch
  where code = p_code and gm_key = p_key and pg_column_size(scene || p_patch) < 200000;
  if not found then raise exception 'sem permissão ou cena grande demais'; end if;
end $$;

-- Cria (sem "id") ou altera só os campos enviados. Jogadores não mexem em tokens escondidos.
create function public.save_token(p_code text, p_token jsonb, p_key uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_gm boolean; t public.tokens; v_id uuid := (p_token->>'id')::uuid;
begin
  select coalesce(gm_key = p_key, false) into v_gm from public.rooms where code = p_code;
  if not found then raise exception 'mesa não encontrada'; end if;
  if v_id is null then
    if (select count(*) from public.tokens where room = p_code) >= 200 then
      raise exception 'limite de tokens atingido';
    end if;
    t.id := gen_random_uuid(); t.room := p_code; t.name := ''; t.color := '#e0a045';
    t.x := 0; t.y := 0; t.size := 1; t.hidden := false; t.created_at := now();
  else
    select * into t from public.tokens where id = v_id and room = p_code for update;
    if not found or (t.hidden and not v_gm) then raise exception 'token indisponível'; end if;
  end if;
  t := jsonb_populate_record(t, p_token - array['id','room','created_at']
         - case when v_gm then array[]::text[] else array['hidden'] end);
  t.name := left(t.name, 40); t.color := left(t.color, 9); t.img := left(t.img, 300);
  if v_id is null then
    insert into public.tokens values (t.*);
  else
    update public.tokens set name = t.name, color = t.color, img = t.img, x = t.x, y = t.y,
      size = t.size, hidden = t.hidden, hp = t.hp, hp_max = t.hp_max, init = t.init
    where id = v_id;
  end if;
  return t.id;
end $$;

create function public.delete_token(p_code text, p_id uuid, p_key uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.tokens t using public.rooms r
  where t.id = p_id and t.room = p_code and r.code = p_code and r.gm_key = p_key;
  if not found then raise exception 'sem permissão'; end if;
end $$;

create function public.roll_dice(p_code text, p_who text, p_n int, p_sides int, p_mod int default 0) returns void
language plpgsql security definer set search_path = '' as $$
declare v_dice int[];
begin
  if p_n not between 1 and 30 or p_sides not between 2 and 1000 or abs(p_mod) > 1000 then
    raise exception 'rolagem inválida';
  end if;
  select array_agg(1 + floor(random() * p_sides)::int) into v_dice from generate_series(1, p_n);
  insert into public.rolls(room, who, formula, dice, total) values (
    p_code, left(coalesce(nullif(trim(p_who), ''), '?'), 30),
    p_n || 'd' || p_sides || case when p_mod > 0 then '+' || p_mod when p_mod < 0 then p_mod::text else '' end,
    v_dice, (select sum(d) from unnest(v_dice) d) + p_mod);
end $$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('images', 'images', true, 3145728, array['image/webp','image/jpeg','image/png']);

create policy "envio de imagens" on storage.objects
  for insert to anon with check (bucket_id = 'images');

-- Migração "times_e_bola"
alter table public.tokens
  add column team smallint not null default 0,
  add column num int,
  add column ball boolean not null default false;

create or replace function public.save_token(p_code text, p_token jsonb, p_key uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_gm boolean; t public.tokens; v_id uuid := (p_token->>'id')::uuid;
begin
  select coalesce(gm_key = p_key, false) into v_gm from public.rooms where code = p_code;
  if not found then raise exception 'mesa não encontrada'; end if;
  if v_id is null then
    if (select count(*) from public.tokens where room = p_code) >= 200 then
      raise exception 'limite de tokens atingido';
    end if;
    t.id := gen_random_uuid(); t.room := p_code; t.name := ''; t.color := '#e0a045';
    t.x := 0; t.y := 0; t.size := 1; t.hidden := false; t.created_at := now();
    t.team := 0; t.ball := false;
  else
    select * into t from public.tokens where id = v_id and room = p_code for update;
    if not found or (t.hidden and not v_gm) then raise exception 'token indisponível'; end if;
  end if;
  t := jsonb_populate_record(t, p_token - array['id','room','created_at','hidden']);
  t.name := left(t.name, 40); t.color := left(t.color, 9); t.img := left(t.img, 300);
  if v_id is null then
    insert into public.tokens values (t.*);
  else
    update public.tokens set name = t.name, color = t.color, img = t.img, x = t.x, y = t.y,
      size = t.size, init = t.init, team = t.team, num = t.num, ball = t.ball
    where id = v_id;
  end if;
  return t.id;
end $$;

