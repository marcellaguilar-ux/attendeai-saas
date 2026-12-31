-- ============================================================
-- Fix: fechar_mesa_multiplos_pagamentos e transferir_mesa_comanda
-- devem operar sobre p_order_ids (ou pedidos do dia atual em SP),
-- nunca somando/movendo pedidos antigos de dias anteriores!
-- ============================================================

-- 1. Pedidos antigos ja entregues antes de 2026-12-30 (antes da coluna paid existir) marcados como paid = true
UPDATE public.menu_orders
SET paid = true, paid_at = COALESCE(paid_at, updated_at)
WHERE status = 'entregue'
  AND paid = false
  AND created_at < '2026-12-30 00:00:00+00'::timestamptz;

-- 2. Atualizar fechar_mesa_multiplos_pagamentos aceitando p_order_ids opcional + fallback do dia atual (America/Sao_Paulo)
CREATE OR REPLACE FUNCTION public.fechar_mesa_multiplos_pagamentos(
  p_table_id uuid,
  p_splits jsonb,
  p_operador text DEFAULT 'Atendente',
  p_order_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_barbershop uuid;
  v_table record;
  v_is_super boolean := (coalesce(auth.jwt()->>'email', '') = 'attendeai.ia@gmail.com');
  v_today_start timestamptz := (date_trunc('day', timezone('America/Sao_Paulo', now())) AT TIME ZONE 'America/Sao_Paulo');
  v_open_order_ids uuid[];
  v_unpaid_order_ids uuid[];
  v_anchor_order_id uuid;
  v_total_pendente numeric := 0;
  v_soma_splits numeric := 0;
  v_caixa_id uuid;
  v_now timestamptz := now();
  v_main_pagamento text;
  v_rec record;
  v_tipo text;
  v_label text;
  v_desc text;
  v_lancamentos int := 0;
BEGIN
  IF p_splits IS NULL OR jsonb_typeof(p_splits) <> 'array' OR jsonb_array_length(p_splits) = 0 THEN
    RAISE EXCEPTION 'Informe ao menos uma forma de pagamento com valor';
  END IF;

  SELECT barbershop_id INTO v_user_barbershop FROM public.users WHERE id = auth.uid();
  SELECT * INTO v_table FROM public.cafe_tables WHERE id = p_table_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Mesa nao encontrada'; END IF;
  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_table.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para esta mesa';
  END IF;

  SELECT
    array_agg(id ORDER BY created_at ASC),
    array_agg(id ORDER BY created_at ASC) FILTER (WHERE paid = false),
    coalesce(SUM(total) FILTER (WHERE paid = false), 0)
  INTO v_open_order_ids, v_unpaid_order_ids, v_total_pendente
  FROM public.menu_orders
  WHERE barbershop_id = v_table.barbershop_id
    AND table_id = v_table.id
    AND status <> 'cancelado'
    AND NOT (status = 'entregue' AND paid = true)
    AND (
      (p_order_ids IS NOT NULL AND id = ANY(p_order_ids))
      OR (p_order_ids IS NULL AND created_at >= v_today_start)
    );

  IF v_open_order_ids IS NULL OR array_length(v_open_order_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'Nenhum pedido em aberto nesta mesa';
  END IF;

  IF v_unpaid_order_ids IS NULL OR v_total_pendente <= 0 THEN
    UPDATE public.menu_orders
    SET status = 'entregue', updated_at = v_now
    WHERE id = ANY(v_open_order_ids);

    RETURN jsonb_build_object(
      'ok', true,
      'caixa_aberto', true,
      'lancamentos', 0,
      'total_pago', 0,
      'mesa', v_table.number
    );
  END IF;

  SELECT
    coalesce(SUM((elem->>'valor')::numeric), 0),
    (SELECT elem2->>'pagamento'
     FROM jsonb_array_elements(p_splits) elem2
     WHERE coalesce((elem2->>'valor')::numeric, 0) > 0
     ORDER BY (elem2->>'valor')::numeric DESC
     LIMIT 1)
  INTO v_soma_splits, v_main_pagamento
  FROM jsonb_array_elements(p_splits) elem;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_splits) elem
    WHERE coalesce((elem->>'valor')::numeric, 0) > 0
      AND coalesce(elem->>'pagamento', '') NOT IN ('dinheiro', 'pix', 'cartao', 'cartao_credito', 'cartao_debito')
  ) THEN
    RAISE EXCEPTION 'Forma de pagamento invalida na divisao';
  END IF;

  IF abs(v_soma_splits - v_total_pendente) > 0.02 THEN
    RAISE EXCEPTION 'A soma dos pagamentos (%) difere do total pendente da mesa (%)', v_soma_splits, v_total_pendente;
  END IF;

  UPDATE public.menu_orders
  SET
    pagamento = COALESCE(pagamento, v_main_pagamento),
    paid = true,
    paid_at = COALESCE(paid_at, v_now),
    status = 'entregue',
    updated_at = v_now
  WHERE id = ANY(v_open_order_ids);

  SELECT id INTO v_caixa_id
  FROM public.cafe_caixa
  WHERE barbershop_id = v_table.barbershop_id AND status = 'aberto'
  ORDER BY opened_at DESC
  LIMIT 1;

  IF v_caixa_id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'caixa_aberto', false,
      'lancamentos', 0,
      'total_pago', v_soma_splits,
      'mesa', v_table.number
    );
  END IF;

  v_anchor_order_id := v_unpaid_order_ids[1];
  DELETE FROM public.cafe_caixa_movimentos
  WHERE order_id = ANY(v_unpaid_order_ids) AND tipo LIKE 'venda_%';

  FOR v_rec IN
    SELECT
      elem->>'pagamento' AS pag,
      SUM((elem->>'valor')::numeric) AS val
    FROM jsonb_array_elements(p_splits) elem
    WHERE coalesce((elem->>'valor')::numeric, 0) > 0
    GROUP BY elem->>'pagamento'
  LOOP
    v_tipo := CASE v_rec.pag
      WHEN 'dinheiro' THEN 'venda_dinheiro'
      WHEN 'pix' THEN 'venda_pix'
      WHEN 'cartao_credito' THEN 'venda_cartao_credito'
      WHEN 'cartao_debito' THEN 'venda_cartao_debito'
      ELSE 'venda_cartao'
    END;

    v_label := CASE v_rec.pag
      WHEN 'dinheiro' THEN 'Dinheiro'
      WHEN 'pix' THEN 'Pix'
      WHEN 'cartao_credito' THEN 'Cartão Crédito'
      WHEN 'cartao_debito' THEN 'Cartão Débito'
      ELSE 'Cartão'
    END;

    v_desc := 'Fechamento Mesa ' || v_table.number
      || ' (' || array_length(v_unpaid_order_ids, 1) || ' pedido(s)) [' || v_label || ']';

    INSERT INTO public.cafe_caixa_movimentos (
      caixa_id, barbershop_id, tipo, amount, description, order_id, created_by
    ) VALUES (
      v_caixa_id,
      v_table.barbershop_id,
      v_tipo,
      round(v_rec.val, 2),
      v_desc,
      v_anchor_order_id,
      coalesce(nullif(trim(p_operador), ''), 'Atendente')
    )
    ON CONFLICT (order_id, tipo) WHERE (order_id IS NOT NULL AND tipo LIKE 'venda_%')
    DO UPDATE SET
      amount = EXCLUDED.amount,
      description = EXCLUDED.description;

    v_lancamentos := v_lancamentos + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'caixa_aberto', true,
    'caixa_id', v_caixa_id,
    'lancamentos', v_lancamentos,
    'total_pago', round(v_soma_splits, 2),
    'mesa', v_table.number
  );
END;
$function$;

DROP FUNCTION IF EXISTS public.fechar_mesa_multiplos_pagamentos(uuid, jsonb, text);
GRANT EXECUTE ON FUNCTION public.fechar_mesa_multiplos_pagamentos(uuid, jsonb, text, uuid[]) TO authenticated;

-- 3. Atualizar transferir_mesa_comanda para tambem restringir ao dia atual (ou p_order_ids)
CREATE OR REPLACE FUNCTION public.transferir_mesa_comanda(
  p_from_table_id uuid,
  p_to_table_id uuid,
  p_order_ids uuid[] DEFAULT NULL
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
  v_today_start timestamptz := (date_trunc('day', timezone('America/Sao_Paulo', now())) AT TIME ZONE 'America/Sao_Paulo');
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
      AND (
        (p_order_ids IS NOT NULL AND id = ANY(p_order_ids))
        OR (p_order_ids IS NULL AND created_at >= v_today_start)
      )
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

DROP FUNCTION IF EXISTS public.transferir_mesa_comanda(uuid, uuid);
GRANT EXECUTE ON FUNCTION public.transferir_mesa_comanda(uuid, uuid, uuid[]) TO authenticated;
