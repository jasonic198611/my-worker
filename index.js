// MysticFate AI Analysis Worker
// 部署在 Railway 上，用于长时间运行的 AI 分析（无超时限制）
// 由 Supabase Edge Function /submit 触发

const express = require('express')
const { createClient } = require('@supabase/supabase-js')
const { callAIAnalysis } = require('./ai')

const app = express()
app.use(express.json({ limit: '50mb' }))

// ============ 启动时验证环境变量 ============
const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const DOUBAO_API_KEY = process.env.DOUBAO_API_KEY

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ 错误: 必须设置 SUPABASE_URL 和 SUPABASE_SERVICE_ROLE_KEY 环境变量')
}

if (!DOUBAO_API_KEY) {
  console.warn('⚠️ 警告: DOUBAO_API_KEY 未设置，AI 分析将失败')
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

// ============ POST /process ============
// 由 Supabase Edge Function /submit 异步触发
// 接收格式: { recordId: 123, userId: "uuid", orderId: "AP-xxx" }
app.post('/process', async (req, res) => {
  // 1. 立即返回 202，避免调用方等待
  res.status(202).json({ accepted: true })

  const { recordId, orderId, userId } = req.body
  console.log(`[process] 收到任务: recordId=${recordId}, orderId=${orderId}, userId=${userId}`)

  // 在后台异步处理
  processAnalysis(recordId, orderId, userId).catch(err => {
    console.error(`[process] 处理失败: recordId=${recordId}`, err.message)
  })
})

// ============ GET /health ============
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    supabaseConfigured: !!SUPABASE_URL && !!SUPABASE_SERVICE_ROLE_KEY,
    doubaoConfigured: !!DOUBAO_API_KEY,
    uptime: process.uptime()
  })
})

// ============ POST /process-pending ============
// 手动/定时触发：处理所有 pending 状态的记录（兜底机制）
app.post('/process-pending', async (req, res) => {
  try {
    const { data: pendingTasks } = await supabase
      .from('ai_analysis_records')
      .select('id, order_id, user_id')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(5)

    if (!pendingTasks || pendingTasks.length === 0) {
      return res.json({ processed: 0 })
    }

    res.json({ accepted: pendingTasks.length, message: '后台处理中...' })

    for (const task of pendingTasks) {
      processAnalysis(task.id, task.order_id, task.user_id).catch(err => {
        console.error(`[process-pending] 处理失败: id=${task.id}`, err.message)
      })
    }
  } catch (err) {
    console.error('[process-pending] 错误:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ============ POST /cleanup-stale ============
// 清理超过 30 分钟的 pending/processing 任务
app.post('/cleanup-stale', async (req, res) => {
  try {
    const staleTime = new Date(Date.now() - 30 * 60 * 1000).toISOString()

    const { data: staleTasks } = await supabase
      .from('ai_analysis_records')
      .select('id, user_id, order_id, points_consumed')
      .in('status', ['pending', 'processing'])
      .lt('created_at', staleTime)

    if (!staleTasks || staleTasks.length === 0) {
      return res.json({ cleaned: 0 })
    }

    let cleaned = 0
    for (const task of staleTasks) {
      // 标记为失败
      await supabase
        .from('ai_analysis_records')
        .update({
          status: 'failed',
          error_msg: '分析超时（超过30分钟）',
          completed_at: new Date().toISOString()
        })
        .eq('id', task.id)

      // 退还积分
      await refundPoints(task.user_id, task.order_id, task.points_consumed)
      cleaned++
    }

    res.json({ cleaned })
  } catch (err) {
    console.error('[cleanup-stale] 错误:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ============ 核心分析逻辑 ============
async function processAnalysis(recordId, orderId, userId) {
  console.log(`[processAnalysis] 开始处理: recordId=${recordId}, orderId=${orderId}`)

  // 1. 锁定记录（仅处理 pending 状态的记录）
  const { data: record, error: lockError } = await supabase
    .from('ai_analysis_records')
    .update({ status: 'processing' })
    .eq('id', recordId)
    .eq('status', 'pending')
    .select()
    .single()

  if (lockError || !record) {
    console.log(`[processAnalysis] 记录 ${recordId} 已被处理或不存在`)
    return
  }

  const { analysis_type, language, image_url } = record

  try {
    // 2. 调用 AI 分析（无超时限制）
    console.log(`[processAnalysis] 调用AI: type=${analysis_type}, lang=${language}`)
    const result = await callAIAnalysis(
      process.env.DOUBAO_API_KEY,
      analysis_type,
      image_url,
      language || 'zh'
    )
    console.log(`[processAnalysis] AI分析完成: recordId=${recordId}`)

    // 3. 更新记录为成功
    await supabase
      .from('ai_analysis_records')
      .update({
        status: 'completed',
        result_text_zh: result.textZh,
        result_text_en: result.textEn,
        completed_at: new Date().toISOString()
      })
      .eq('id', recordId)

    console.log(`[processAnalysis] 记录 ${recordId} 分析成功`)

    // 4. 发送推送通知
    await sendPushNotification(userId, analysis_type, true).catch(() => {})

  } catch (err) {
    console.error(`[processAnalysis] 分析失败: recordId=${recordId}`, err.message)

    // 5. 标记失败并退还积分
    const errMsg = (language === 'zh')
      ? `AI分析服务暂不可用，积分已退还: ${err.message}`
      : `AI analysis service unavailable, points refunded: ${err.message}`

    await supabase
      .from('ai_analysis_records')
      .update({
        status: 'failed',
        error_msg: errMsg,
        completed_at: new Date().toISOString()
      })
      .eq('id', recordId)

    await refundPoints(userId, orderId, record.points_consumed || 200)

    // 发送失败通知
    await sendPushNotification(userId, analysis_type, false).catch(() => {})
  }
}

// ============ 退还积分 ============
async function refundPoints(userId, orderId, points) {
  // 获取当前积分
  const { data: userData } = await supabase
    .from('users')
    .select('points')
    .eq('id', userId)
    .single()

  const currentPoints = userData?.points || 0
  const newPoints = currentPoints + points

  // 退还积分
  await supabase.from('users').update({ points: newPoints }).eq('id', userId)

  // 记录积分流水
  await supabase.from('point_logs').insert({
    user_id: userId,
    change_amount: points,
    change_type: 'EARN_AI_ANALYSIS_REFUND',
    description: `${orderId}分析失败，积分退还`,
    balance_after: newPoints,
    related_order_id: orderId,
    created_at: new Date().toISOString()
  })
}

// ============ 发送推送通知 ============
async function sendPushNotification(userId, analysisType, success) {
  try {
    const { data: userData } = await supabase
      .from('users')
      .select('fcm_token')
      .eq('id', userId)
      .single()

    if (!userData?.fcm_token) return

    const typeName = analysisType === 'palm' ? '手相' : '面相'
    const typeNameEn = analysisType === 'palm' ? 'Palm' : 'Face'

    const title = success ? `${typeName}分析已完成` : `${typeName}分析未完成`
    const body = success
      ? `您的${typeName}分析已完成，点击查看报告`
      : `${typeName}分析失败，200积分已退还，请稍后重试`

    const fcmServerKey = process.env.FCM_SERVER_KEY
    if (!fcmServerKey) return

    await fetch('https://fcm.googleapis.com/fcm/send', {
      method: 'POST',
      headers: {
        'Authorization': `key=${fcmServerKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: userData.fcm_token,
        notification: { title, body },
        data: {
          type: 'ai_analysis',
          analysis_type: analysisType,
          status: success ? 'completed' : 'failed',
        },
      }),
    })
  } catch (error) {
    console.error('Push notification error:', error)
  }
}

// ============ 启动服务器 ============
const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`✅ MysticFate AI Worker 启动成功，端口: ${PORT}`)
  console.log(`   Supabase: ${SUPABASE_URL ? '已配置' : '未配置'}`)
  console.log(`   豆包API: ${DOUBAO_API_KEY ? '已配置' : '未配置'}`)
  console.log(`   健康检查: http://localhost:${PORT}/health`)
})