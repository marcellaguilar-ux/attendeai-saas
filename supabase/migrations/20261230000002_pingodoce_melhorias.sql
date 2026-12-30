-- ============================================================
-- AttendeAI — Pingo Doce: Melhorias (Itens 1, 2, 4, 6, 7, 8)
-- 1. Pagamento opcional ("A definir"), credito/debito, paid/paid_at
-- 2. Status 'aceito' no fluxo de pedidos
-- 3. Entrada unica e idempotente no caixa (RPC registrar_pagamento_pedido)
-- 4. Comanda persistente no celular (comanda_token + RPC get_comanda_status)
-- 5. RPC get_delivery_knowledge_chunks para calculo exato de frete por bairro
-- ============================================================

-- 1. MENU_ORDERS: pagamento sem default 'dinheiro', suportando credito/debito e pago
ALTER TABLE public.menu_orders
  ALTER COLUMN pagamento DROP DEFAULT;

ALTER TABLE public.menu_orders
  DROP CONSTRAINT IF EXISTS menu_orders_pagamento_check;

ALTER TABLE public.menu_orders
  ADD CONSTRAINT menu_orders_pagamento_check
  CHECK (
    pagamento IS NULL
    OR pagamento IN ('pix', 'dinheiro', 'cartao', 'cartao_credito', 'cartao_debito')
  );

ALTER TABLE public.menu_orders
  ADD COLUMN IF NOT EXISTS paid boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS comanda_token text;

-- 2. MENU_ORDERS: ampliar status para incluir 'aceito' e 'aberta'
ALTER TABLE public.menu_orders
  DROP CONSTRAINT IF EXISTS menu_orders_status_check;

ALTER TABLE public.menu_orders
  ADD CONSTRAINT menu_orders_status_check
  CHECK (
    status IN (
      'aguardando_pagamento',
      'aberta',
      'recebido',
      'aceito',
      'em_preparo',
      'pronto',
      'saiu_entrega',
      'entregue',
      'cancelado'
    )
  );

CREATE INDEX IF NOT EXISTS idx_menu_orders_comanda_token
  ON public.menu_orders (barbershop_id, comanda_token, created_at)
  WHERE comanda_token IS NOT NULL;

-- 3. CAFE_CAIXA_MOVIMENTOS: distinguir cartao credito/debito + unicidade por order_id
ALTER TABLE public.cafe_caixa_movimentos
  DROP CONSTRAINT IF EXISTS cafe_caixa_movimentos_tipo_check;

ALTER TABLE public.cafe_caixa_movimentos
  ADD CONSTRAINT cafe_caixa_movimentos_tipo_check
  CHECK (
    tipo IN (
      'suprimento',
      'sangria',
      'venda_dinheiro',
      'venda_pix',
      'venda_cartao',
      'venda_cartao_credito',
      'venda_cartao_debito',
      'cancelamento'
    )
  );

-- Indice unico parcial: garante no nivel do banco que um pedido entra NO MAXIMO UMA VEZ como venda no caixa
CREATE UNIQUE INDEX IF NOT EXISTS idx_caixa_movimentos_unique_venda_order
  ON public.cafe_caixa_movimentos (order_id)
  WHERE order_id IS NOT NULL AND tipo LIKE 'venda_%';

-- 4. Atualizar caixa_resumo() para somar cartao, credito e debito em total_vendas_cartao + detalhes
CREATE OR REPLACE FUNCTION public.caixa_resumo(p_caixa_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $function$
SELECT jsonb_build_object(
  'caixa_id', c.id,
  'status', c.status,
  'opened_by', c.opened_by,
  'opened_at', c.opened_at,
  'opening_amount', c.opening_amount,
  'total_vendas_dinheiro', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'venda_dinheiro'), 0),
  'total_vendas_pix', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'venda_pix'), 0),
  'total_vendas_cartao', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo IN ('venda_cartao', 'venda_cartao_credito', 'venda_cartao_debito')), 0),
  'total_vendas_cartao_credito', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'venda_cartao_credito'), 0),
  'total_vendas_cartao_debito', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'venda_cartao_debito'), 0),
  'total_suprimentos', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'suprimento'), 0),
  'total_sangrias', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'sangria'), 0),
  'total_cancelamentos', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo = 'cancelamento'), 0),
  'expected_cash', public.calc_expected_cash(c.id),
  'qtd_pedidos', (SELECT COUNT(*) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo LIKE 'venda_%'),
  'faturamento_total', COALESCE((SELECT SUM(amount) FROM public.cafe_caixa_movimentos WHERE caixa_id = c.id AND tipo LIKE 'venda_%'), 0)
)
FROM public.cafe_caixa c
WHERE c.id = p_caixa_id;
$function$;

-- 5. RPC atomica e idempotente: registrar pagamento de pedido + lancar no caixa aberto (1x por pedido)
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

  SELECT barbershop_id INTO v_user_barbershop
  FROM public.users
  WHERE id = auth.uid();

  SELECT o.* INTO v_order
  FROM public.menu_orders o
  WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido nao encontrado';
  END IF;

  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_order.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para este pedido';
  END IF;

  IF v_order.status = 'cancelado' THEN
    RAISE EXCEPTION 'Nao e possivel registrar pagamento de pedido cancelado';
  END IF;

  -- Atualiza pedido
  UPDATE public.menu_orders
  SET
    pagamento = p_pagamento,
    paid = true,
    paid_at = COALESCE(paid_at, v_now),
    status = CASE WHEN p_marcar_entregue THEN 'entregue' ELSE status END,
    updated_at = v_now
  WHERE id = p_order_id;

  -- Mapeia tipo de movimento no caixa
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

  -- Busca caixa aberto
  SELECT id INTO v_caixa_id
  FROM public.cafe_caixa
  WHERE barbershop_id = v_order.barbershop_id
    AND status = 'aberto'
  ORDER BY opened_at DESC
  LIMIT 1;

  IF v_caixa_id IS NULL THEN
    -- Ainda assim atualiza movimento existente se ja tiver sido lancado em algum caixa
    UPDATE public.cafe_caixa_movimentos
    SET tipo = v_tipo, amount = v_order.total, description = v_desc
    WHERE order_id = p_order_id AND tipo LIKE 'venda_%';

    RETURN jsonb_build_object(
      'ok', true,
      'caixa_aberto', false,
      'lancado_caixa', false,
      'order_id', p_order_id,
      'pagamento', p_pagamento,
      'total', v_order.total
    );
  END IF;

  -- Upsert idempotente pelo indice unico parcial em order_id (venda_*)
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
  ON CONFLICT (order_id) WHERE (order_id IS NOT NULL AND tipo LIKE 'venda_%')
  DO UPDATE SET
    tipo = EXCLUDED.tipo,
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

-- 6. RPC para atualizar apenas a forma de pagamento (sem marcar entregue se ainda em andamento; se ja pago, sincroniza caixa!)
CREATE OR REPLACE FUNCTION public.atualizar_pagamento_pedido(
  p_order_id uuid,
  p_pagamento text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_barbershop uuid;
  v_order record;
  v_tipo text;
  v_label text;
  v_desc text;
  v_mesa_num int;
  v_is_super boolean := (coalesce(auth.jwt()->>'email', '') = 'attendeai.ia@gmail.com');
BEGIN
  IF p_pagamento IS NOT NULL AND p_pagamento NOT IN ('dinheiro', 'pix', 'cartao', 'cartao_credito', 'cartao_debito') THEN
    RAISE EXCEPTION 'Forma de pagamento invalida: %', p_pagamento;
  END IF;

  SELECT barbershop_id INTO v_user_barbershop FROM public.users WHERE id = auth.uid();
  SELECT o.* INTO v_order FROM public.menu_orders o WHERE o.id = p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pedido nao encontrado'; END IF;
  IF NOT v_is_super AND (v_user_barbershop IS NULL OR v_user_barbershop <> v_order.barbershop_id) THEN
    RAISE EXCEPTION 'Sem permissao para este pedido';
  END IF;

  UPDATE public.menu_orders
  SET pagamento = p_pagamento, updated_at = now()
  WHERE id = p_order_id;

  -- Se ja houver lancamento de venda no caixa e pagamento foi alterado, sincroniza o tipo no caixa
  IF p_pagamento IS NOT NULL THEN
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

    UPDATE public.cafe_caixa_movimentos
    SET tipo = v_tipo, description = v_desc
    WHERE order_id = p_order_id AND tipo LIKE 'venda_%';
  END IF;

  RETURN jsonb_build_object('ok', true, 'order_id', p_order_id, 'pagamento', p_pagamento);
END;
$function$;

GRANT EXECUTE ON FUNCTION public.atualizar_pagamento_pedido(uuid, text) TO authenticated;

-- 7. RPC publica segura para o celular: consultar todos os pedidos + itens + status da comanda aberta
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
            'unit_price', i.unit_price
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

-- 8. Atualizar create_whatsapp_order para aceitar cartao_credito / cartao_debito / NULL ("a definir")
CREATE OR REPLACE FUNCTION public.create_whatsapp_order(
  p_barbershop_id uuid,
  p_client_name text,
  p_client_whatsapp text,
  p_total numeric,
  p_taxa_entrega numeric,
  p_pagamento text,
  p_troco text DEFAULT NULL::text,
  p_endereco_rua text DEFAULT NULL::text,
  p_endereco_bairro text DEFAULT NULL::text,
  p_endereco_complemento text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text,
  p_items jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order_id uuid;
  v_numero text;
  v_pagamento text;
  v_item jsonb;
BEGIN
  v_pagamento := CASE
    WHEN lower(coalesce(p_pagamento, '')) IN ('pix', 'dinheiro', 'cartao', 'cartao_credito', 'cartao_debito') THEN lower(p_pagamento)
    ELSE NULL
  END;

  SELECT 'WPP-' || lpad((COUNT(*) + 1)::text, 4, '0')
    INTO v_numero
    FROM public.menu_orders
   WHERE barbershop_id = p_barbershop_id;

  INSERT INTO public.menu_orders (
    barbershop_id, source, channel, client_name, client_whatsapp,
    status, total, notes, endereco_rua, endereco_bairro,
    endereco_complemento, pagamento, troco, taxa_entrega, numero_pedido
  ) VALUES (
    p_barbershop_id, 'whatsapp_delivery', 'delivery', p_client_name, p_client_whatsapp,
    'recebido', p_total, p_notes, p_endereco_rua, p_endereco_bairro,
    p_endereco_complemento, v_pagamento, p_troco, p_taxa_entrega, v_numero
  )
  RETURNING id INTO v_order_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(p_items, '[]'::jsonb))
  LOOP
    INSERT INTO public.menu_order_items (
      order_id, product_id, product_name, quantity, unit_price, notes
    ) VALUES (
      v_order_id,
      NULLIF(v_item->>'product_id', '')::uuid,
      coalesce(v_item->>'product_name', 'Item'),
      GREATEST(1, coalesce((v_item->>'quantity')::int, 1)),
      coalesce((v_item->>'unit_price')::numeric, 0),
      NULLIF(v_item->>'notes', '')
    );
  END LOOP;

  RETURN jsonb_build_object(
    'order_id', v_order_id,
    'numero_pedido', v_numero,
    'total', p_total
  );
END;
$function$;

-- 9. RPC para o agente ler os chunks da tabela de entregas (Conhecimento) sem depender de RLS anon
CREATE OR REPLACE FUNCTION public.get_delivery_knowledge_chunks(p_barbershop_id uuid)
RETURNS TABLE(doc_name text, content text)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT kc.doc_name, kc.content
  FROM public.knowledge_chunks kc
  WHERE kc.barbershop_id = p_barbershop_id
    AND (
      lower(kc.doc_name) LIKE '%entrega%'
      OR lower(kc.doc_name) LIKE '%taxa%'
      OR lower(kc.doc_name) LIKE '%bairro%'
      OR lower(kc.doc_name) LIKE '%frete%'
      OR lower(kc.content) LIKE '%bairro%'
    )
  ORDER BY kc.created_at ASC;
$function$;

-- 10. Garantir Realtime em cafe_caixa_movimentos e menu_orders
DO $$
BEGIN
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.cafe_caixa_movimentos;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.menu_orders;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
END $$;
