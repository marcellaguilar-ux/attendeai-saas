-- ============================================================
-- AttendeAI — Pingo Doce:
-- 1. Suporte a fechamento de mesa com multiplas formas de pagamento
--    (indice unico composto (order_id, tipo) + RPC fechar_mesa_multiplos_pagamentos)
-- 2. Novo horario de funcionamento (Janeiro): Seg-Sab 13:00-19:00, Dom fechado
-- 3. Mensagem automatica fora do horario cadastrada em cafe_configuracoes
-- ============================================================

-- 1. Ajustar indice unico em cafe_caixa_movimentos para permitir pagamento misto (1 linha por forma por order_id)
DROP INDEX IF EXISTS public.idx_caixa_movimentos_unique_venda_order;
CREATE UNIQUE INDEX idx_caixa_movimentos_unique_venda_order_tipo
  ON public.cafe_caixa_movimentos (order_id, tipo)
  WHERE order_id IS NOT NULL AND tipo LIKE 'venda_%';

-- Atualizar registrar_pagamento_pedido para limpar eventual venda_* de outro tipo antes do upsert (100% idempotente)
CREATE OR REPLACE FUNCTION public.registrar_pagamento_pedido(
  p_order_id uuid,
  p_pagamento text,
  p_operador text DEFAULT 'Atendente',
  p_marcar_entregue boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_barbershop uuid;
  v_order record;
  v_caixa_id uuid;
  v_tipo text;
  v_label text;
  v_desc text;
  v_mesa_num int;
  v_now timestamptz := now();
  v_is_super boolean := (coalesce(auth.jwt()->>'email', '') = 'attendeai.ia@gmail.com');
BEGIN
  IF p_pagamento IS NULL OR p_pagamento NOT IN ('dinheiro', 'pix', 'cartao', 'cartao_credito', 'cartao_debito') THEN
    RAISE EXCEPTION 'Forma de pagamento invalida: %', coalesce(p_pagamento, 'NULL');
  END IF;

  SELECT barbershop_id INTO v_user_barbershop FROM public.users WHERE id = auth.uid();
  SELECT o.* INTO v_order FROM public.menu_orders o WHERE o.id = p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pedido nao encontrado'; END IF;
  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_order.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para este pedido';
  END IF;
  IF v_order.status = 'cancelado' THEN
    RAISE EXCEPTION 'Nao e possivel registrar pagamento de pedido cancelado';
  END IF;

  UPDATE public.menu_orders
  SET
    pagamento = p_pagamento,
    paid = true,
    paid_at = COALESCE(paid_at, v_now),
    status = CASE WHEN p_marcar_entregue THEN 'entregue' ELSE status END,
    updated_at = v_now
  WHERE id = p_order_id;

  v_tipo := CASE p_pagamento
    WHEN 'dinheiro' THEN 'venda_dinheiro'
    WHEN 'pix' THEN 'venda_pix'
    WHEN 'cartao_credito' THEN 'venda_cartao_credito'
    WHEN 'cartao_debito' THEN 'venda_cartao_debito'
    ELSE 'venda_cartao'
  END;

  v_label := CASE p_pagamento
    WHEN 'dinheiro' THEN 'Dinheiro'
    WHEN 'pix' THEN 'Pix'
    WHEN 'cartao_credito' THEN 'Cartão Crédito'
    WHEN 'cartao_debito' THEN 'Cartão Débito'
    ELSE 'Cartão'
  END;

  IF v_order.table_id IS NOT NULL THEN
    SELECT number INTO v_mesa_num FROM public.cafe_tables WHERE id = v_order.table_id;
  END IF;

  v_desc := 'Pedido ' || coalesce(v_order.numero_pedido, '#' || left(v_order.id::text, 6))
    || ' — ' || coalesce(v_order.client_name, 'Cliente')
    || CASE WHEN v_mesa_num IS NOT NULL THEN ' (Mesa ' || v_mesa_num || ')'
            WHEN v_order.channel = 'delivery' THEN ' (Delivery)'
            ELSE '' END
    || ' [' || v_label || ']';

  SELECT id INTO v_caixa_id
  FROM public.cafe_caixa
  WHERE barbershop_id = v_order.barbershop_id AND status = 'aberto'
  ORDER BY opened_at DESC
  LIMIT 1;

  IF v_caixa_id IS NULL THEN
    -- Remove outros tipos se existiam e atualiza o existente se houver
    DELETE FROM public.cafe_caixa_movimentos
    WHERE order_id = p_order_id AND tipo LIKE 'venda_%' AND tipo <> v_tipo;
    UPDATE public.cafe_caixa_movimentos
    SET amount = v_order.total, description = v_desc
    WHERE order_id = p_order_id AND tipo = v_tipo;

    RETURN jsonb_build_object(
      'ok', true,
      'caixa_aberto', false,
      'lancado_caixa', false,
      'order_id', p_order_id,
      'pagamento', p_pagamento,
      'total', v_order.total
    );
  END IF;

  -- Remove lancamentos anteriores de outros tipos para este pedido (evita duplicar ao trocar forma)
  DELETE FROM public.cafe_caixa_movimentos
  WHERE order_id = p_order_id AND tipo LIKE 'venda_%' AND tipo <> v_tipo;

  INSERT INTO public.cafe_caixa_movimentos (
    caixa_id, barbershop_id, tipo, amount, description, order_id, created_by
  ) VALUES (
    v_caixa_id,
    v_order.barbershop_id,
    v_tipo,
    v_order.total,
    v_desc,
    p_order_id,
    coalesce(nullif(trim(p_operador), ''), 'Atendente')
  )
  ON CONFLICT (order_id, tipo) WHERE (order_id IS NOT NULL AND tipo LIKE 'venda_%')
  DO UPDATE SET
    amount = EXCLUDED.amount,
    description = EXCLUDED.description;

  RETURN jsonb_build_object(
    'ok', true,
    'caixa_aberto', true,
    'lancado_caixa', true,
    'caixa_id', v_caixa_id,
    'order_id', p_order_id,
    'pagamento', p_pagamento,
    'tipo', v_tipo,
    'total', v_order.total
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.registrar_pagamento_pedido(uuid, text, text, boolean) TO authenticated;

-- 2. RPC: Fechar conta da mesa dividindo o valor em multiplas formas de pagamento
--    p_splits: [{"pagamento":"dinheiro","valor":20.00},{"pagamento":"cartao_credito","valor":18.98}]
CREATE OR REPLACE FUNCTION public.fechar_mesa_multiplos_pagamentos(
  p_table_id uuid,
  p_splits jsonb,
  p_operador text DEFAULT 'Atendente'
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

  -- Pedidos em aberto da mesa (inclui os ja pagos mas ainda nao entregues, e os nao pagos)
  SELECT
    array_agg(id ORDER BY created_at ASC),
    array_agg(id ORDER BY created_at ASC) FILTER (WHERE paid = false),
    coalesce(SUM(total) FILTER (WHERE paid = false), 0)
  INTO v_open_order_ids, v_unpaid_order_ids, v_total_pendente
  FROM public.menu_orders
  WHERE barbershop_id = v_table.barbershop_id
    AND table_id = v_table.id
    AND status <> 'cancelado'
    AND NOT (status = 'entregue' AND paid = true);

  IF v_open_order_ids IS NULL OR array_length(v_open_order_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'Nenhum pedido em aberto nesta mesa';
  END IF;

  -- Se todos ja estavam pagos e so faltava entregar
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

  -- Validar splits e somar valores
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

  -- Atualiza todos os pedidos em aberto da mesa como pagos e entregues
  UPDATE public.menu_orders
  SET
    pagamento = COALESCE(pagamento, v_main_pagamento),
    paid = true,
    paid_at = COALESCE(paid_at, v_now),
    status = 'entregue',
    updated_at = v_now
  WHERE id = ANY(v_open_order_ids);

  -- Busca caixa aberto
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

  -- Usa o primeiro pedido nao pago como ancora e limpa eventuais vendas previas dos pedidos nao pagos
  v_anchor_order_id := v_unpaid_order_ids[1];
  DELETE FROM public.cafe_caixa_movimentos
  WHERE order_id = ANY(v_unpaid_order_ids) AND tipo LIKE 'venda_%';

  -- Agrupa por forma de pagamento e lanca 1 movimento por forma no caixa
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

GRANT EXECUTE ON FUNCTION public.fechar_mesa_multiplos_pagamentos(uuid, jsonb, text) TO authenticated;

-- 3. Novo horario de Janeiro para Pingo Doce: Seg-Sab 13:00-19:00, Dom fechado
UPDATE public.business_hours
SET hora_inicio = '13:00', hora_fim = '19:00', fechado = false
WHERE barbershop_id = 'd9f37169-8894-461c-96c2-8d4ec54dfb78'
  AND dia_semana IN (1, 2, 3, 4, 5, 6);

UPDATE public.business_hours
SET hora_inicio = NULL, hora_fim = NULL, fechado = true
WHERE barbershop_id = 'd9f37169-8894-461c-96c2-8d4ec54dfb78'
  AND dia_semana = 0;

-- 4. Mensagem oficial fora do horario em cafe_configuracoes + modo auto garantido
INSERT INTO public.cafe_configuracoes (barbershop_id, chave, valor, updated_at)
VALUES (
  'd9f37169-8894-461c-96c2-8d4ec54dfb78',
  'mensagem_fechado',
  E'Agradecemos o contato! Nosso horário de atendimento é das 13h às 19h de segunda a sábado!\nPara encomendas, deixe registrado o que precisa que iremos responder no horário anunciado!',
  now()
)
ON CONFLICT (barbershop_id, chave)
DO UPDATE SET valor = EXCLUDED.valor, updated_at = now();

INSERT INTO public.cafe_configuracoes (barbershop_id, chave, valor, updated_at)
VALUES (
  'd9f37169-8894-461c-96c2-8d4ec54dfb78',
  'loja_status_modo',
  'auto',
  now()
)
ON CONFLICT (barbershop_id, chave)
DO NOTHING;

-- 5. Atualizar horario no script ai_prompt do Pingo Doce
UPDATE public.barbershops
SET ai_prompt = replace(
  replace(ai_prompt, 'seg-sex 09h-18h, sab 09h-18h', 'seg-sab 13h-19h'),
  '09h-18h', '13h-19h'
)
WHERE id = 'd9f37169-8894-461c-96c2-8d4ec54dfb78'
  AND ai_prompt IS NOT NULL;
