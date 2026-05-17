// AI 分析核心模块 - 调用豆包 API 进行手相/面相分析
// 无超时限制（适合 Railway 等长运行环境）

const DOUBAO_API_URL = 'https://ark.cn-beijing.volces.com/api/v3/responses'
const DOUBAO_MODEL = 'doubao-seed-1-6-vision-250815'

/**
 * 调用豆包 API 进行 AI 分析
 * @param {string} apiKey - 豆包 API Key
 * @param {string} analysisType - "palm" 或 "face"
 * @param {string} imageBase64 - 图片 base64 数据
 * @param {string} language - "zh" 或 "en"
 * @returns {Promise<{textZh: string, textEn: string}>} 双语分析报告
 */
async function callAIAnalysis(apiKey, analysisType, imageBase64, language = 'zh') {
  if (!apiKey) {
    throw new Error('AI分析服务暂不可用（API Key 未配置）')
  }
  if (!imageBase64) {
    throw new Error('图片数据丢失')
  }

  const isZh = language === 'zh'
  const systemPrompt = buildPrompt(analysisType, isZh)
  const userPrompt = isZh
    ? `请仔细观察我的${analysisType === 'palm' ? '手掌' : '面部'}照片，给我详细的分析报告`
    : `Please analyze my ${analysisType === 'palm' ? 'palm' : 'face'} photo and give me a detailed report`

  // 调用豆包 API（无超时限制）
  const response = await fetch(DOUBAO_API_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: DOUBAO_MODEL,
      max_output_tokens: 8192,
      input: [
        {
          role: 'system',
          content: [{ type: 'input_text', text: systemPrompt }],
        },
        {
          role: 'user',
          content: [
            { type: 'input_image', image_url: `data:image/jpeg;base64,${imageBase64}` },
            { type: 'input_text', text: userPrompt },
          ],
        },
      ],
    }),
  })

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(`豆包API错误 (${response.status}): ${errorText}`)
  }

  const data = await response.json()

  // 提取返回内容
  let content = ''
  const outputArr = data.output
  if (Array.isArray(outputArr)) {
    for (const item of outputArr) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content) {
          if ((c.type === 'output_text' || c.type === 'text') && c.text) {
            content = c.text
            break
          }
        }
        if (content) break
      }
    }
  }
  if (!content && data.output?.text) {
    content = data.output.text
  }
  if (!content && data.output?.choices?.[0]?.message?.content) {
    content = data.output.choices[0].message.content
  }

  if (!content) {
    throw new Error('AI分析API返回内容为空')
  }

  // 解析中英文双语内容
  const result = parseBilingualContent(content)
  if (!result) {
    throw new Error('解析AI返回内容失败')
  }
  return result
}

/**
 * 构建 AI 提示词
 */
function buildPrompt(analysisType, isZh) {
  if (isZh) {
    return `你是一位资深的手相/面相分析师，精通中西方相学、心理学和健康医学。用户上传了一张清晰的${analysisType === 'palm' ? '手掌照片（手心朝上）' : '正面面部照片'}。请生成一篇自然流畅的长文分析报告。

要求：
1. **不要使用任何章节标题、列表、Markdown**，所有内容以连贯段落呈现。
2. **字数**：中文1800-2200字，英文1400-1700词（先后输出，中间用"--- English Version ---"分隔）。
3. **内容必须覆盖**：${analysisType === 'palm' ? '手型、生命线、智慧线、感情线、命运线（如有）、至少3个掌丘、手指特征、特殊标记' : '脸型、三庭、五官、至少4个十二宫、其他特征（颧骨、下巴、人中、痣等）、气色'}。
4. **性格解读**：每个特征都要关联到用户的性格、行为倾向、内心世界，性格解读占全文40%以上。
5. **风格**：亲切、温暖，使用"您"，避免绝对化用语。适当加入生活建议和开运小贴士。
6. **输出**：直接输出报告正文，无需额外说明。

请开始分析。`
  } else {
    return `You are a senior ${analysisType === 'palm' ? 'palm' : 'face'} reader with deep knowledge of Western and Chinese physiognomy, psychology, and health science. The user has uploaded a clear ${analysisType === 'palm' ? 'palm photo (palm facing up)' : 'front-facing facial photo'}. Generate a natural, flowing long-form analysis report.

Requirements:
1. **Do NOT use any section titles, lists, or Markdown**. All content should be in连贯 paragraphs.
2. **Length**: Chinese 1800-2200 characters first, then English 1400-1700 words (separate with "--- English Version ---").
3. **Must cover**: ${analysisType === 'palm' ? 'Palm type, Life Line, Head Line, Heart Line, Fate Line (if present), at least 3 mounts, finger features, special marks' : 'Face shape, Three Courts, Five Features, at least 4 of Twelve Palaces, other features (cheekbones, chin, philtrum, moles, complexion)'}.
4. **Personality analysis**: Each feature must be linked to personality, behavioral tendencies, and inner world. Personality analysis should be at least 40% of the content.
5. **Style**: Warm, professional, use "you", avoid absolute statements. Include life advice and luck enhancement tips.
6. **Output**: Directly output the report text, no additional explanations.

Please begin the analysis.`
  }
}

/**
 * 解析中英文双语内容
 */
function parseBilingualContent(content) {
  if (!content || !content.trim()) return null

  const separator = '--- English Version ---'
  const separatorIndex = content.indexOf(separator)

  if (separatorIndex > 0) {
    return {
      textZh: content.substring(0, separatorIndex).trim(),
      textEn: content.substring(separatorIndex + separator.length).trim()
    }
  }

  // 如果没有分隔符，检测内容语言
  const chineseCharCount = (content.match(/[\u4e00-\u9fff]/g) || []).length
  if (chineseCharCount > 10) {
    return { textZh: content.trim(), textEn: '' }
  }

  return { textZh: '', textEn: content.trim() }
}

module.exports = { callAIAnalysis }