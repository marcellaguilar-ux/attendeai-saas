import { NextResponse } from 'next/server'

const AGENT_BASES: Record<string, string> = {
  'd9f37169-8894-461c-96c2-8d4ec54dfb78': 'https://bia.swipee.com.br', // Pingo Doce
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const barbershopId = searchParams.get('barbershop_id')

  if (!barbershopId) {
    return NextResponse.json({ error: 'Missing barbershop_id' }, { status: 400 })
  }

  const agentBase = AGENT_BASES[barbershopId]
  if (!agentBase) {
    return NextResponse.json({ error: 'Agent not configured' }, { status: 404 })
  }

  try {
    const res = await fetch(`${agentBase}/health`, {
      signal: AbortSignal.timeout(8000),
    })
    const data = await res.json()
    return NextResponse.json(data)
  } catch (e: any) {
    console.error('[agent-status] Error:', e.message)
    return NextResponse.json(
      { status: 'error', error: 'Agent unreachable' },
      { status: 502 },
    )
  }
}
