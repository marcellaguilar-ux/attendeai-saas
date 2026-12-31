-- ============================================================
-- AttendeAI — Pingo Doce: 5 Novas Melhorias Operacionais
-- 1. Transferir mesa (pedido individual ou comanda inteira)
-- 2. Remover / ajustar item de pedido com recalculo de total e caixa
-- 3. Abrir / fechar loja e cardapio (modo auto/aberto/fechado + RPC get_store_status)
-- 4. Observacoes por item retornadas em get_comanda_status
-- 5. Rastreio de wa_message_id e correcao em messages (WhatsApp)
-- ============================================================

-- 1. MESSAGES: colunas para rastrear wamid da Meta e edicoes/correcoes
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS wa_message_id text,
  ADD COLUMN IF NOT EXISTS edited_content text,
  ADD COLUMN IF NOT EXISTS edited_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_messages_wa_message_id
  ON public.messages (wa_message_id)
  WHERE wa_message_id IS NOT NULL;

-- 2. RLS de cafe_configuracoes e business_hours (liberar status da loja para anon + superadmin gerenciar)
DROP POLICY IF EXISTS "Anon reads delivery config" ON public.cafe_configuracoes;
CREATE POLICY "Anon reads delivery config"
  ON public.cafe_configuracoes
  FOR SELECT
  TO anon
  USING (
    chave = ANY (ARRAY[
      'taxa_entrega'::text,
      'pedido_minimo_delivery'::text,
      'delivery_ativo'::text,
      'loja_status_modo'::text,
      'cardapio_presencial_ativo'::text,
      'mensagem_fechado'::text
    ])
  );

DROP POLICY IF EXISTS "Super admin manages all configuracoes" ON public.cafe_configuracoes;
CREATE POLICY "Super admin manages all configuracoes"
  ON public.cafe_configuracoes
  FOR ALL
  TO authenticated
  USING ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com')
  WITH CHECK ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com');

DROP POLICY IF EXISTS "Super admin manages all business hours" ON public.business_hours;
CREATE POLICY "Super admin manages all business hours"
  ON public.business_hours
  FOR ALL
  TO authenticated
  USING ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com')
  WITH CHECK ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com');

-- 3. RPC: Transferir UM pedido para outra mesa
CREATE OR REPLACE FUNCTION public.transferir_mesa_pedido(
  p_order_id uuid,
  p_target_table_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_barbershop uuid;
  v_order record;
  v_table record;
  v_is_super boolean := (coalesce(auth.jwt()->>'email', '') = 'attendeai.ia@gmail.com');
BEGIN
  SELECT barbershop_id INTO v_user_barbershop FROM public.users WHERE id = auth.uid();
  SELECT * INTO v_order FROM public.menu_orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido nao encontrado';
  END IF;

  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_order.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para alterar este pedido';
  END IF;

  SELECT * INTO v_table
  FROM public.cafe_tables
  WHERE id = p_target_table_id AND barbershop_id = v_order.barbershop_id AND active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Mesa de destino invalida ou inativa';
  END IF;

  UPDATE public.menu_orders
  SET table_id = v_table.id,
      updated_at = now()
  WHERE id = p_order_id;

  -- Atualiza descricao no caixa caso ja tenha sido lancado
  UPDATE public.cafe_caixa_movimentos
  SET description = regexp_replace(description, '\(Mesa \d+\)', '(Mesa ' || v_table.number || ')')
  WHERE order_id = p_order_id AND tipo LIKE 'venda_%';

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', p_order_id,
    'table_id', v_table.id,
    'mesa_numero', v_table.number
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.transferir_mesa_pedido(uuid, uuid) TO authenticated;

-- 4. RPC: Transferir TODA a comanda em aberto de uma mesa para outra
CREATE OR REPLACE FUNCTION public.transferir_mesa_comanda(
  p_from_table_id uuid,
  p_to_table_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_barbershop uuid;
  v_from record;
  v_to record;
  v_moved int := 0;
  v_is_super boolean := (coalesce(auth.jwt()->>'email', '') = 'attendeai.ia@gmail.com');
BEGIN
  IF p_from_table_id = p_to_table_id THEN
    RAISE EXCEPTION 'A mesa de destino deve ser diferente da mesa de origem';
  END IF;

  SELECT barbershop_id INTO v_user_barbershop FROM public.users WHERE id = auth.uid();
  SELECT * INTO v_from FROM public.cafe_tables WHERE id = p_from_table_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mesa de origem nao encontrada'; END IF;

  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_from.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para esta mesa';
  END IF;

  SELECT * INTO v_to
  FROM public.cafe_tables
  WHERE id = p_to_table_id AND barbershop_id = v_from.barbershop_id AND active = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mesa de destino invalida ou inativa'; END IF;

  WITH moved AS (
    UPDATE public.menu_orders
    SET table_id = v_to.id,
        updated_at = now()
    WHERE barbershop_id = v_from.barbershop_id
      AND table_id = v_from.id
      AND status <> 'cancelado'
      AND NOT (status = 'entregue' AND paid = true)
    RETURNING id
  )
  SELECT COUNT(*) INTO v_moved FROM moved;

  RETURN jsonb_build_object(
    'ok', true,
    'moved_orders', v_moved,
    'from_mesa', v_from.number,
    'to_mesa', v_to.number,
    'to_table_id', v_to.id
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.transferir_mesa_comanda(uuid, uuid) TO authenticated;

-- 5. RPC: Remover ou reduzir 1 unidade de um item de pedido, recalculando total (e caixa se houver)
CREATE OR REPLACE FUNCTION public.remover_item_pedido(
  p_item_id uuid,
  p_remover_tudo boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_barbershop uuid;
  v_item record;
  v_order record;
  v_subtotal numeric := 0;
  v_remaining int := 0;
  v_new_total numeric := 0;
  v_pedido_cancelado boolean := false;
  v_is_super boolean := (coalesce(auth.jwt()->>'email', '') = 'attendeai.ia@gmail.com');
BEGIN
  SELECT barbershop_id INTO v_user_barbershop FROM public.users WHERE id = auth.uid();

  SELECT * INTO v_item FROM public.menu_order_items WHERE id = p_item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Item nao encontrado';
  END IF;

  SELECT * INTO v_order FROM public.menu_orders WHERE id = v_item.order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido nao encontrado';
  END IF;

  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_order.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para alterar este pedido';
  END IF;

  IF v_order.status = 'cancelado' THEN
    RAISE EXCEPTION 'Nao e possivel alterar itens de um pedido cancelado';
  END IF;

  IF NOT p_remover_tudo AND v_item.quantity > 1 THEN
    UPDATE public.menu_order_items
    SET quantity = quantity - 1
    WHERE id = p_item_id;
  ELSE
    DELETE FROM public.menu_order_items
    WHERE id = p_item_id;
  END IF;

  SELECT
    coalesce(SUM(quantity * unit_price), 0),
    COUNT(*)
  INTO v_subtotal, v_remaining
  FROM public.menu_order_items
  WHERE order_id = v_order.id;

  IF v_remaining = 0 THEN
    v_new_total := 0;
    v_pedido_cancelado := true;
    UPDATE public.menu_orders
    SET total = 0,
        status = 'cancelado',
        updated_at = now()
    WHERE id = v_order.id;

    DELETE FROM public.cafe_caixa_movimentos
    WHERE order_id = v_order.id AND tipo LIKE 'venda_%';
  ELSE
    v_new_total := v_subtotal + coalesce(v_order.taxa_entrega, 0);
    UPDATE public.menu_orders
    SET total = v_new_total,
        updated_at = now()
    WHERE id = v_order.id;

    -- Se o pedido ja tinha lancamento no caixa, mantem o valor sincronizado
    UPDATE public.cafe_caixa_movimentos
    SET amount = v_new_total
    WHERE order_id = v_order.id AND tipo LIKE 'venda_%';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'remaining_items', v_remaining,
    'new_total', v_new_total,
    'pedido_cancelado', v_pedido_cancelado
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.remover_item_pedido(uuid, boolean) TO authenticated;

-- 6. Atualizar get_comanda_status para incluir observacoes (notes) dos itens
CREATE OR REPLACE FUNCTION public.get_comanda_status(
  p_barbershop_id uuid,
  p_comanda_token text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_orders jsonb;
  v_total numeric := 0;
  v_abertos int := 0;
  v_total_orders int := 0;
BEGIN
  IF p_comanda_token IS NULL OR length(trim(p_comanda_token)) < 8 THEN
    RETURN jsonb_build_object('orders', '[]'::jsonb, 'total', 0, 'encerrada', false);
  END IF;

  SELECT
    coalesce(jsonb_agg(
      jsonb_build_object(
        'id', o.id,
        'numero_pedido', o.numero_pedido,
        'client_name', o.client_name,
        'status', o.status,
        'paid', o.paid,
        'pagamento', o.pagamento,
        'total', o.total,
        'channel', o.channel,
        'mesa', t.number,
        'created_at', o.created_at,
        'updated_at', o.updated_at,
        'items', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'id', i.id,
            'product_name', i.product_name,
            'variant_label', i.variant_label,
            'quantity', i.quantity,
            'unit_price', i.unit_price,
            'notes', i.notes
          ) ORDER BY i.id)
          FROM public.menu_order_items i
          WHERE i.order_id = o.id
        ), '[]'::jsonb)
      ) ORDER BY o.created_at ASC
    ), '[]'::jsonb),
    coalesce(SUM(CASE WHEN o.status <> 'cancelado' THEN o.total ELSE 0 END), 0),
    COUNT(*) FILTER (WHERE o.status <> 'cancelado' AND NOT (o.paid = true AND o.status = 'entregue')),
    COUNT(*)
  INTO v_orders, v_total, v_abertos, v_total_orders
  FROM public.menu_orders o
  LEFT JOIN public.cafe_tables t ON t.id = o.table_id
  WHERE o.barbershop_id = p_barbershop_id
    AND o.comanda_token = p_comanda_token;

  RETURN jsonb_build_object(
    'orders', v_orders,
    'total', v_total,
    'encerrada', (v_total_orders > 0 AND v_abertos = 0)
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.get_comanda_status(uuid, text) TO anon, authenticated;

-- 7. RPC publica: Status aberto/fechado da loja e cardapio (fonte unica para Painel, Cardapio e Bia)
CREATE OR REPLACE FUNCTION public.get_store_status(
  p_barbershop_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_now_sp timestamp := timezone('America/Sao_Paulo', now());
  v_dow int := extract(dow from v_now_sp)::int; -- 0=Dom .. 6=Sab
  v_time_str text := to_char(v_now_sp, 'HH24:MI');
  v_modo text := 'auto';
  v_presencial_cfg boolean := true;
  v_delivery_cfg boolean := true;
  v_msg_fechado text := '';
  v_today record;
  v_dentro_horario boolean := true;
  v_horario_hoje text := '';
  v_horarios_resumo text := '';
  v_aberta boolean := true;
  v_motivo text := null;
  v_has_hours boolean := false;
BEGIN
  SELECT
    coalesce(MAX(CASE WHEN chave = 'loja_status_modo' THEN valor END), 'auto'),
    coalesce(MAX(CASE WHEN chave = 'cardapio_presencial_ativo' THEN valor END), 'true') <> 'false',
    coalesce(MAX(CASE WHEN chave = 'delivery_ativo' THEN valor END), 'true') <> 'false',
    coalesce(MAX(CASE WHEN chave = 'mensagem_fechado' THEN valor END), '')
  INTO v_modo, v_presencial_cfg, v_delivery_cfg, v_msg_fechado
  FROM public.cafe_configuracoes
  WHERE barbershop_id = p_barbershop_id;

  SELECT EXISTS(SELECT 1 FROM public.business_hours WHERE barbershop_id = p_barbershop_id)
  INTO v_has_hours;

  IF v_has_hours THEN
    SELECT dia_semana, hora_inicio, hora_fim, fechado
    INTO v_today
    FROM public.business_hours
    WHERE barbershop_id = p_barbershop_id AND dia_semana = v_dow
    LIMIT 1;

    IF NOT FOUND OR coalesce(v_today.fechado, false) OR v_today.hora_inicio IS NULL OR v_today.hora_fim IS NULL THEN
      v_dentro_horario := false;
      v_horario_hoje := 'Fechado hoje';
    ELSE
      v_horario_hoje := left(v_today.hora_inicio, 5) || ' às ' || left(v_today.hora_fim, 5);
      v_dentro_horario := (v_time_str >= left(v_today.hora_inicio, 5) AND v_time_str < left(v_today.hora_fim, 5));
    END IF;

    SELECT string_agg(
      (CASE dia_semana
        WHEN 0 THEN 'Dom'
        WHEN 1 THEN 'Seg'
        WHEN 2 THEN 'Ter'
        WHEN 3 THEN 'Qua'
        WHEN 4 THEN 'Qui'
        WHEN 5 THEN 'Sex'
        WHEN 6 THEN 'Sáb'
      END) || ': ' ||
      CASE WHEN coalesce(fechado, false) OR hora_inicio IS NULL OR hora_fim IS NULL
           THEN 'Fechado'
           ELSE left(hora_inicio, 5) || '–' || left(hora_fim, 5)
      END,
      ' | '
      ORDER BY CASE WHEN dia_semana = 0 THEN 7 ELSE dia_semana END
    )
    INTO v_horarios_resumo
    FROM public.business_hours
    WHERE barbershop_id = p_barbershop_id;
  ELSE
    v_dentro_horario := true;
    v_horario_hoje := '09:00 às 18:00';
    v_horarios_resumo := 'Seg–Sáb: 09:00–18:00 | Dom: Fechado';
  END IF;

  IF v_modo = 'fechado' THEN
    v_aberta := false;
    v_motivo := 'Loja fechada manualmente pela equipe';
  ELSIF v_modo = 'aberto' THEN
    v_aberta := true;
    v_motivo := null;
  ELSE
    v_aberta := v_dentro_horario;
    IF NOT v_aberta THEN
      v_motivo := 'Fora do horário de funcionamento';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'aberta', v_aberta,
    'modo', v_modo,
    'dentro_horario', v_dentro_horario,
    'presencial_ativo', v_presencial_cfg,
    'delivery_ativo', v_delivery_cfg,
    'presencial_aberto', (v_aberta AND v_presencial_cfg),
    'delivery_aberto', (v_aberta AND v_delivery_cfg),
    'horario_hoje', v_horario_hoje,
    'horarios_resumo', v_horarios_resumo,
    'mensagem_fechado', nullif(trim(v_msg_fechado), ''),
    'motivo', v_motivo,
    'hora_atual_sp', v_time_str
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.get_store_status(uuid) TO anon, authenticated;

-- 8. Realtime em menu_order_items e cafe_configuracoes
DO $$
BEGIN
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.menu_order_items;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.cafe_configuracoes;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
END $$;
