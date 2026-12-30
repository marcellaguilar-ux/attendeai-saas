-- ============================================================
-- Fix RLS em menu_order_items e menu_orders para usuarios autenticados
-- Causa: menu_order_items so tinha policies de SELECT para authenticated
-- (INSERT existia apenas para anon), bloqueando criacao manual de pedidos
-- no painel (Pedidos / Mesas) e testes no cardapio quando logado.
-- ============================================================

-- 1. Owner pode inserir, atualizar e excluir itens dos pedidos da propria loja
DROP POLICY IF EXISTS "Owner manages own order items" ON public.menu_order_items;
CREATE POLICY "Owner manages own order items"
  ON public.menu_order_items
  FOR ALL
  TO authenticated
  USING (
    order_id IN (
      SELECT mo.id
      FROM public.menu_orders mo
      WHERE mo.barbershop_id IN (
        SELECT u.barbershop_id
        FROM public.users u
        WHERE u.id = auth.uid()
      )
    )
  )
  WITH CHECK (
    order_id IN (
      SELECT mo.id
      FROM public.menu_orders mo
      WHERE mo.barbershop_id IN (
        SELECT u.barbershop_id
        FROM public.users u
        WHERE u.id = auth.uid()
      )
    )
  );

-- 2. Super admin pode gerenciar todos os pedidos e itens
DROP POLICY IF EXISTS "Super admin manages all order items" ON public.menu_order_items;
CREATE POLICY "Super admin manages all order items"
  ON public.menu_order_items
  FOR ALL
  TO authenticated
  USING ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com')
  WITH CHECK ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com');

DROP POLICY IF EXISTS "Super admin manages all orders" ON public.menu_orders;
CREATE POLICY "Super admin manages all orders"
  ON public.menu_orders
  FOR ALL
  TO authenticated
  USING ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com')
  WITH CHECK ((auth.jwt() ->> 'email') = 'attendeai.ia@gmail.com');
