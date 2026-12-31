'use client'
import { useState, useEffect } from 'react'
import { createClient } from '@/lib/supabase'
import { Clock, ChefHat, CheckCircle, Package, XCircle, Trash2 } from 'lucide-react'

type OrderItem = {
  id: string; product_name: string; variant_label: string | null
  quantity: number; unit_price: number; notes?: string | null
}
type CafeTable = { id: string; number: number }
type Order = {
  id: string; barbershop_id: string; table_id: string | null
  source: string; channel?: string | null; client_name: string | null; status: string
  total: number; pagamento?: string | null; paid?: boolean; notes: string | null; created_at: string
  menu_order_items: OrderItem[]
}

const PAYMENT_OPTIONS = [
  { value: '', label: 'A definir' },
  { value: 'dinheiro', label: 'Dinheiro' },
  { value: 'pix', label: 'Pix' },
  { value: 'cartao_credito', label: 'Cartão de Crédito' },
  { value: 'cartao_debito', label: 'Cartão de Débito' },
]

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string; icon: typeof Clock }> = {
  recebido:   { label: 'Recebido',     color: '#5b9cff', bg: 'rgba(91,156,255,0.1)',  icon: Clock },
  aceito:     { label: 'Aceito',       color: '#3b82f6', bg: 'rgba(59,130,246,0.12)', icon: CheckCircle },
  em_preparo: { label: 'Em Preparo',   color: '#f5a623', bg: 'rgba(245,166,35,0.1)',  icon: ChefHat },
  pronto:     { label: 'Indo p/ mesa', color: 'var(--dash-accent)', bg: 'rgba(0,229,160,0.1)', icon: CheckCircle },
  entregue:   { label: 'Entregue',     color: 'var(--dash-text-muted)', bg: 'rgba(108,120,132,0.1)', icon: Package },
  cancelado:  { label: 'Cancelado',    color: '#ff6079', bg: 'rgba(255,96,121,0.1)',  icon: XCircle },
}
const STATUS_FLOW = ['recebido', 'aceito', 'em_preparo', 'pronto', 'entregue']

const card: React.CSSProperties = {
  background: 'var(--dash-bg-card)', border: '1px solid var(--dash-border)', borderRadius: 14, padding: 18,
}

const BRL = (n: number) => Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

function timeAgo(dateStr: string) {
  const diff = Date.now() - new Date(dateStr).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'agora'
  if (mins < 60) return `${mins}min`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h`
  return `${Math.floor(hrs / 24)}d`
}

export default function PedidosClient({ barbershopId, initialOrders }: {
  barbershopId: string; initialOrders: Order[]
}) {
  const supabase = createClient()
  const [orders, setOrders] = useState(initialOrders)
  const [tables, setTables] = useState<CafeTable[]>([])
  const [filterStatus, setFilterStatus] = useState<string>('active')
  const [notice, setNotice] = useState<string | null>(null)
  const [removingItemId, setRemovingItemId] = useState<string | null>(null)

  useEffect(() => {
    supabase
      .from('cafe_tables')
      .select('id, number')
      .eq('barbershop_id', barbershopId)
      .eq('active', true)
      .order('number')
      .then(({ data }) => {
        if (data) setTables(data as CafeTable[])
      })
  }, [barbershopId, supabase])

  // Realtime subscription for new/updated orders
  useEffect(() => {
    async function reloadOrder(id: string) {
      const { data } = await supabase
        .from('menu_orders')
        .select('*, menu_order_items(*)')
        .eq('id', id)
        .single()
      if (data) {
        setOrders(prev => prev.some(o => o.id === data.id) ? prev.map(o => o.id === data.id ? data : o) : [data, ...prev])
      }
    }

    const channel = supabase
      .channel('menu_orders_realtime')
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'menu_orders',
        filter: `barbershop_id=eq.${barbershopId}`,
      }, async (payload) => {
        if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
          await reloadOrder((payload.new as { id: string }).id)
        }
      })
      .subscribe()

    return () => { supabase.removeChannel(channel) }
  }, [barbershopId, supabase])

  async function changeTable(orderId: string, targetTableId: string) {
    if (!targetTableId) return
    const { data, error } = await supabase.rpc('transferir_mesa_pedido', {
      p_order_id: orderId,
      p_target_table_id: targetTableId,
    })
    if (error) {
      setNotice('Erro ao alterar mesa: ' + error.message)
      return
    }
    const res = data as { mesa_numero?: number } | null
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, table_id: targetTableId } : o))
    setNotice(`Pedido movido para a Mesa ${res?.mesa_numero ?? ''}.`)
  }

  async function removeItem(orderId: string, item: OrderItem, removerTudo: boolean) {
    if (removerTudo && !window.confirm(`Excluir "${item.quantity}x ${item.product_name}" do pedido?`)) return
    setRemovingItemId(item.id)
    const { data, error } = await supabase.rpc('remover_item_pedido', {
      p_item_id: item.id,
      p_remover_tudo: removerTudo,
    })
    setRemovingItemId(null)
    if (error) {
      setNotice('Erro ao remover item: ' + error.message)
      return
    }
    const { data: refreshed } = await supabase
      .from('menu_orders')
      .select('*, menu_order_items(*)')
      .eq('id', orderId)
      .single()
    if (refreshed) {
      setOrders(prev => prev.map(o => o.id === orderId ? refreshed : o))
    }
    const res = data as { pedido_cancelado?: boolean } | null
    if (res?.pedido_cancelado) {
      setNotice('Último item removido — pedido cancelado automaticamente.')
    }
  }

  async function updatePayment(orderId: string, pagamento: string | null) {
    const { error } = await supabase.rpc('atualizar_pagamento_pedido', {
      p_order_id: orderId,
      p_pagamento: pagamento,
    })
    if (!error) {
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, pagamento } : o))
    }
  }

  async function updateStatus(orderId: string, newStatus: string) {
    const target = orders.find(o => o.id === orderId)
    if (newStatus === 'entregue' && target && !target.paid && target.pagamento) {
      const { data, error } = await supabase.rpc('registrar_pagamento_pedido', {
        p_order_id: orderId,
        p_pagamento: target.pagamento,
        p_operador: 'Atendente',
        p_marcar_entregue: true,
      })
      if (!error) {
        const res = data as { caixa_aberto?: boolean } | null
        setOrders(prev => prev.map(o => o.id === orderId ? { ...o, status: 'entregue', paid: true } : o))
        if (res && res.caixa_aberto === false) {
          setNotice('Pedido salvo como pago, mas não há caixa aberto no momento.')
        }
      }
      return
    }
    const { error } = await supabase
      .from('menu_orders')
      .update({ status: newStatus, updated_at: new Date().toISOString() })
      .eq('id', orderId)
    if (!error) {
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, status: newStatus } : o))
    }
  }

  function nextStatus(current: string): string | null {
    const idx = STATUS_FLOW.indexOf(current)
    if (idx < 0 || idx >= STATUS_FLOW.length - 1) return null
    return STATUS_FLOW[idx + 1]
  }

  const filteredOrders = filterStatus === 'active'
    ? orders.filter(o => ['recebido', 'aceito', 'em_preparo', 'pronto'].includes(o.status))
    : filterStatus === 'all'
    ? orders
    : orders.filter(o => o.status === filterStatus)

  const activeCount = orders.filter(o => ['recebido', 'aceito', 'em_preparo', 'pronto'].includes(o.status)).length

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 960 }}>
      {/* Header */}
      <div>
        <h1 style={{ fontSize: 24, fontWeight: 600, color: 'var(--dash-text)', letterSpacing: '-0.025em' }}>
          Pedidos
        </h1>
        <p style={{ color: 'var(--dash-text-muted)', fontSize: 13.5, marginTop: 4 }}>
          {activeCount} pedidos ativos · Atualização em tempo real
        </p>
      </div>

      {notice && (
        <div style={{
          padding: '10px 14px', borderRadius: 10, fontSize: 13,
          background: 'rgba(245,166,35,0.12)', border: '1px solid rgba(245,166,35,0.35)', color: '#f5a623',
        }}>
          {notice}
        </div>
      )}

      {/* Status filters */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {[
          { key: 'active', label: `Ativos (${activeCount})` },
          { key: 'recebido', label: 'Recebidos' },
          { key: 'aceito', label: 'Aceitos' },
          { key: 'em_preparo', label: 'Em Preparo' },
          { key: 'pronto', label: 'Indo p/ mesa' },
          { key: 'entregue', label: 'Entregues' },
          { key: 'all', label: 'Todos' },
        ].map(f => (
          <button key={f.key} onClick={() => setFilterStatus(f.key)} style={{
            padding: '6px 14px', borderRadius: 20, border: '1px solid var(--dash-border)',
            background: filterStatus === f.key ? 'var(--dash-accent)' : 'transparent',
            color: filterStatus === f.key ? '#000' : 'var(--dash-text-muted)',
            fontSize: 12.5, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit',
            borderColor: filterStatus === f.key ? 'var(--dash-accent)' : 'var(--dash-border)',
          }}>
            {f.label}
          </button>
        ))}
      </div>

      {/* Orders */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {filteredOrders.map(order => {
          const cfg = STATUS_CONFIG[order.status] || STATUS_CONFIG.recebido
          const Icon = cfg.icon
          const next = nextStatus(order.status)

          return (
            <div key={order.id} style={card}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ flex: 1 }}>
                  {/* Status + time */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    <div style={{
                      display: 'inline-flex', alignItems: 'center', gap: 5,
                      padding: '3px 10px', borderRadius: 6, background: cfg.bg,
                      fontSize: 11.5, fontWeight: 600, color: cfg.color,
                    }}>
                      <Icon size={12} /> {cfg.label}
                    </div>
                    <span style={{ color: 'var(--dash-text-dim)', fontSize: 11.5 }}>
                      {timeAgo(order.created_at)}
                    </span>
                    {order.source === 'qrcode' && (
                      <span style={{ color: 'var(--dash-text-muted)', fontSize: 11 }}>QR Code</span>
                    )}
                  </div>

                  {/* Client + table */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <p style={{ color: 'var(--dash-text)', fontSize: 14, fontWeight: 500, margin: 0 }}>
                      {order.client_name || 'Cliente anônimo'}
                    </p>
                    {order.channel !== 'delivery' && tables.length > 0 && order.status !== 'cancelado' && (
                      <select
                        value={order.table_id || ''}
                        onChange={e => changeTable(order.id, e.target.value)}
                        title="Alterar mesa do pedido"
                        style={{
                          background: 'var(--dash-bg-input)',
                          border: '1px solid var(--dash-border)',
                          borderRadius: 6,
                          padding: '3px 7px',
                          color: 'var(--dash-text-secondary)',
                          fontSize: 11.5,
                          fontFamily: 'inherit',
                          cursor: 'pointer',
                        }}
                      >
                        <option value="">Sem mesa</option>
                        {tables.map(t => (
                          <option key={t.id} value={t.id}>Mesa {t.number}</option>
                        ))}
                      </select>
                    )}
                  </div>

                  {/* Items */}
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {order.menu_order_items?.map(item => (
                      <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--dash-text-secondary)' }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <span>
                            {item.quantity}x {item.product_name}
                            {item.variant_label && <span style={{ color: 'var(--dash-text-muted)' }}> ({item.variant_label})</span>}
                          </span>
                          {item.notes && (
                            <div style={{ fontSize: 11.5, color: '#f5a623', fontStyle: 'italic', marginTop: 1 }}>
                              Obs: {item.notes}
                            </div>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span>{BRL(item.unit_price * item.quantity)}</span>
                          {order.status !== 'cancelado' && (
                            <>
                              {item.quantity > 1 && (
                                <button
                                  type="button"
                                  disabled={removingItemId === item.id}
                                  onClick={() => removeItem(order.id, item, false)}
                                  title="Reduzir 1 unidade"
                                  style={{
                                    background: 'var(--dash-bg-input)', border: '1px solid var(--dash-border)',
                                    borderRadius: 5, padding: '2px 5px', cursor: 'pointer',
                                    color: 'var(--dash-text-secondary)', fontSize: 11, fontWeight: 600,
                                  }}
                                >
                                  -1
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={removingItemId === item.id}
                                onClick={() => removeItem(order.id, item, true)}
                                title="Excluir item do pedido"
                                style={{
                                  background: 'rgba(255,96,121,0.12)', border: 'none',
                                  borderRadius: 5, padding: 4, cursor: 'pointer',
                                  color: '#ff6079', display: 'flex', alignItems: 'center',
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Total + Pagamento */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 10, flexWrap: 'wrap' }}>
                    <p style={{ color: 'var(--dash-accent)', fontSize: 15, fontWeight: 700, margin: 0 }}>
                      Total: {BRL(order.total)}
                    </p>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <select
                        value={order.pagamento || ''}
                        disabled={order.status === 'cancelado'}
                        onChange={e => updatePayment(order.id, e.target.value || null)}
                        style={{
                          background: 'var(--dash-bg-input)',
                          border: '1px solid var(--dash-border)',
                          borderRadius: 8,
                          padding: '5px 8px',
                          color: 'var(--dash-text)',
                          fontSize: 12,
                          fontFamily: 'inherit',
                          cursor: 'pointer',
                        }}
                      >
                        {PAYMENT_OPTIONS.map(o => (
                          <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                        {order.pagamento === 'cartao' && <option value="cartao">Cartão</option>}
                      </select>
                      {order.paid && (
                        <span style={{
                          fontSize: 11, fontWeight: 600, padding: '3px 8px',
                          borderRadius: 6, background: 'rgba(0,229,160,0.12)', color: 'var(--dash-accent)',
                        }}>
                          Pago
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Status stepper */}
                  {order.status !== 'cancelado' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 0, marginTop: 14 }}>
                      {STATUS_FLOW.map((step, i) => {
                        const stepCfg = STATUS_CONFIG[step]
                        const StepIcon = stepCfg.icon
                        const currentIdx = STATUS_FLOW.indexOf(order.status)
                        const isDone = i <= currentIdx
                        const isCurrent = i === currentIdx
                        const isNext = i === currentIdx + 1
                        const isClickable = isNext && currentIdx < STATUS_FLOW.length - 1

                        return (
                          <div key={step} style={{ display: 'flex', alignItems: 'center', flex: i < STATUS_FLOW.length - 1 ? 1 : undefined }}>
                            <button
                              onClick={isClickable ? () => updateStatus(order.id, step) : undefined}
                              disabled={!isClickable}
                              title={isClickable ? `Avançar para ${stepCfg.label}` : stepCfg.label}
                              style={{
                                width: 36, height: 36, borderRadius: 10, border: 'none', flexShrink: 0,
                                background: isDone ? stepCfg.bg : isNext ? 'var(--dash-bg-hover)' : 'var(--dash-bg)',
                                color: isDone ? stepCfg.color : isNext ? 'var(--dash-text-muted)' : 'var(--dash-text-dim)',
                                display: 'flex', alignItems: 'center', justifyContent: 'center',
                                cursor: isClickable ? 'pointer' : 'default',
                                transition: 'all .15s ease',
                                outline: isCurrent ? `2px solid ${stepCfg.color}` : isNext ? '2px dashed var(--dash-border-hover)' : 'none',
                                outlineOffset: 2,
                                position: 'relative',
                              }}
                            >
                              <StepIcon size={16} strokeWidth={isDone ? 2.5 : 1.8} />
                            </button>
                            {i < STATUS_FLOW.length - 1 && (
                              <div style={{
                                flex: 1, height: 2, minWidth: 12,
                                background: i < currentIdx ? stepCfg.color : 'var(--dash-border)',
                                opacity: i < currentIdx ? 0.4 : 1,
                                transition: 'background .15s ease',
                              }} />
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                  {order.status !== 'cancelado' && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4, padding: '0 2px' }}>
                      {STATUS_FLOW.map((step, i) => {
                        const stepCfg = STATUS_CONFIG[step]
                        const currentIdx = STATUS_FLOW.indexOf(order.status)
                        const isDone = i <= currentIdx
                        return (
                          <span key={step} style={{
                            fontSize: 9.5, fontWeight: isDone ? 600 : 400, letterSpacing: '-0.01em',
                            color: isDone ? stepCfg.color : 'var(--dash-text-dim)',
                            textAlign: 'center', width: 52,
                          }}>
                            {stepCfg.label}
                          </span>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Cancel */}
                {order.status !== 'cancelado' && order.status !== 'entregue' && (
                  <button onClick={() => updateStatus(order.id, 'cancelado')} style={{
                    padding: '6px 10px', borderRadius: 8, border: '1px solid #ff607933',
                    background: 'transparent', color: '#ff6079', fontSize: 11, fontWeight: 500,
                    cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0,
                  }}>
                    <XCircle size={13} />
                  </button>
                )}
              </div>
            </div>
          )
        })}

        {filteredOrders.length === 0 && (
          <div style={{ textAlign: 'center', padding: 48, color: 'var(--dash-text-muted)' }}>
            <Package size={40} style={{ margin: '0 auto 12px', opacity: 0.3 }} />
            <p style={{ fontSize: 14 }}>Nenhum pedido encontrado</p>
          </div>
        )}
      </div>
    </div>
  )
}
