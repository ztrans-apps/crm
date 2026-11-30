// Message service - handles message business logic
import { BaseService } from './base.service'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { MediaAttachment } from '@/lib/types/chat'
import { inboxCacheKey, invalidateInboxCache, withInboxCache } from '@/lib/cache/inbox-cache'

const QUOTED_MESSAGE_COLUMNS = 'id, content, sender_type, is_from_me, sender_id, media_url, message_type, whatsapp_message_id'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SendMessageParams {
  sessionId: string
  whatsappNumber: string
  content: string
  conversationId: string
  userId: string
  media?: MediaAttachment
}

export class MessageService extends BaseService {
  private serviceUrl: string

  constructor(supabaseClient?: SupabaseClient) {
    super(supabaseClient)
    // Use Next.js API route as proxy to WhatsApp service
    this.serviceUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
  }

  /**
   * Get messages for a conversation with pagination
   */
  async getMessages(conversationId: string, limit: number = 20, offset: number = 0) {
    return withInboxCache(
      inboxCacheKey('thread', conversationId, limit, offset),
      () => this.queryMessages(conversationId, limit, offset)
    )
  }

  private async queryMessages(conversationId: string, limit: number, offset: number) {
    try {
      this.log('MessageService', 'Getting messages', { conversationId, limit, offset })

      // First get conversation to get contact info
      const { data: conversation } = await this.supabase
        .from('conversations')
        .select('contact:contacts(*)')
        .eq('id', conversationId)
        .single()

      // Get messages without join first
      const { data, error } = await this.supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1)

      if (error) {
        this.handleError(error, 'MessageService.getMessages')
      }

      // Reverse to show oldest first (for chat display)
      const reversedData = (data || []).reverse()
      const contact = conversation?.contact || null
      const quotedByKey = await this.loadQuotedMessages(conversationId, reversedData)

      const senderIds = new Set<string>()
      for (const msg of reversedData) {
        if (msg.sender_id) senderIds.add(msg.sender_id)
      }
      for (const quoted of quotedByKey.values()) {
        if (quoted?.sender_id) senderIds.add(quoted.sender_id)
      }

      // One profile lookup for senders and quoted senders (was one query per quote).
      let senderProfiles: Record<string, any> = {}
      if (senderIds.size > 0) {
        const { data: profiles } = await this.supabase
          .from('profiles')
          .select('id, full_name, email, avatar_url')
          .in('id', [...senderIds])

        if (profiles) {
          senderProfiles = profiles.reduce((acc: Record<string, any>, profile: any) => {
            acc[profile.id] = profile
            return acc
          }, {})
        }
      }

      const messagesWithQuoted = reversedData.map((msg: any) => {
        const quoted = msg.quoted_message_id ? quotedByKey.get(msg.quoted_message_id) : null
        const quotedMessage = quoted
          ? {
              ...quoted,
              sent_by_user: quoted.sender_id ? senderProfiles[quoted.sender_id] || null : null,
              contact,
            }
          : null

        return {
          ...msg,
          sent_by_user: msg.sender_id ? senderProfiles[msg.sender_id] || null : null,
          contact,
          quoted_message: quotedMessage,
        }
      })

      console.log('📋 getMessages result:', {
        conversationId,
        totalMessages: messagesWithQuoted.length,
        sampleMessage: messagesWithQuoted[0] ? {
          id: messagesWithQuoted[0].id,
          sender_id: messagesWithQuoted[0].sender_id,
          sent_by_user: messagesWithQuoted[0].sent_by_user,
          has_sent_by_user: !!messagesWithQuoted[0].sent_by_user
        } : null
      })

      return messagesWithQuoted
    } catch (error) {
      this.handleError(error, 'MessageService.getMessages')
    }
  }

  /**
   * Resolve every quoted message on the page in two queries at most:
   * one by WhatsApp id, one by CRM id. The previous code queried once per message.
   */
  private async loadQuotedMessages(conversationId: string, messages: any[]) {
    const quotedIds = [...new Set(messages.map((msg) => msg.quoted_message_id).filter(Boolean))]
    const found = new Map<string, any>()
    if (quotedIds.length === 0) return found

    const { data: byWhatsappId } = await this.supabase
      .from('messages')
      .select(QUOTED_MESSAGE_COLUMNS)
      .eq('conversation_id', conversationId)
      .in('whatsapp_message_id', quotedIds)

    for (const row of byWhatsappId || []) {
      if (row.whatsapp_message_id) found.set(row.whatsapp_message_id, row)
      if (row.id) found.set(row.id, row)
    }

    const missingUuids = quotedIds.filter((id) => !found.has(id) && UUID_RE.test(id))
    if (missingUuids.length > 0) {
      const { data: byId } = await this.supabase
        .from('messages')
        .select(QUOTED_MESSAGE_COLUMNS)
        .eq('conversation_id', conversationId)
        .in('id', missingUuids)

      for (const row of byId || []) {
        if (row.id) found.set(row.id, row)
        if (row.whatsapp_message_id) found.set(row.whatsapp_message_id, row)
      }
    }

    return found
  }

  /**
   * Get single message with relations (for realtime updates)
   */
  async getMessage(messageId: string): Promise<any> {
    try {
      this.log('MessageService', 'Getting single message', { messageId })

      // Get message without join
      const { data: message, error } = await this.supabase
        .from('messages')
        .select('*')
        .eq('id', messageId)
        .single()

      if (error) {
        this.handleError(error, 'MessageService.getMessage')
        return null
      }

      // Get sender profile separately if sender_id exists
      let sentByUser = null
      if (message.sender_id) {
        const { data: profile } = await this.supabase
          .from('profiles')
          .select('id, full_name, email, avatar_url')
          .eq('id', message.sender_id)
          .single()
        
        sentByUser = profile
      }

      console.log('🔍 getMessage result:', {
        messageId,
        sender_id: message?.sender_id,
        sent_by_user: sentByUser,
        has_sent_by_user: !!sentByUser
      })

      // Get conversation to get contact info
      const { data: conversation } = await this.supabase
        .from('conversations')
        .select('contact:contacts(*)')
        .eq('id', message.conversation_id)
        .single()

      // Fetch quoted message if any
      let quotedMessage = null
      if (message.quoted_message_id) {
        // Find quoted message by whatsapp_message_id OR by id
        // Use maybeSingle() to avoid 406 error when not found
        let { data: quoted } = await this.supabase
          .from('messages')
          .select('id, content, sender_type, is_from_me, sender_id, media_url, message_type')
          .eq('whatsapp_message_id', message.quoted_message_id)
          .eq('conversation_id', message.conversation_id)
          .maybeSingle()
        
        // If not found by whatsapp_message_id, try by id (for CRM messages)
        if (!quoted) {
          // Only try by id if quoted_message_id looks like a UUID
          const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.quoted_message_id)
          
          if (isUUID) {
            const result = await this.supabase
              .from('messages')
              .select('id, content, sender_type, is_from_me, sender_id, media_url, message_type')
              .eq('id', message.quoted_message_id)
              .eq('conversation_id', message.conversation_id)
              .maybeSingle()
            
            quoted = result.data
          }
        }
        
        if (quoted) {
          // Get sender profile if exists
          let quotedSentByUser = null
          if (quoted.sender_id) {
            const { data: profile } = await this.supabase
              .from('profiles')
              .select('id, full_name')
              .eq('id', quoted.sender_id)
              .maybeSingle()
            
            quotedSentByUser = profile
          }
          
          quotedMessage = {
            ...quoted,
            sent_by_user: quotedSentByUser,
            contact: conversation?.contact || null
          }
        }
      }

      // Add contact info, sender info, and quoted message to message
      return {
        ...message,
        sent_by_user: sentByUser,
        contact: conversation?.contact || null,
        quoted_message: quotedMessage
      }
    } catch (error) {
      this.handleError(error, 'MessageService.getMessage')
      return null
    }
  }

  /**
   * Send message via WhatsApp
   */
  async sendMessage(params: SendMessageParams) {
    try {
      this.log('MessageService', 'Sending message', {
        conversationId: params.conversationId,
        hasMedia: !!params.media,
      })

      // Validate params
      if (!params.content.trim() && !params.media) {
        throw new Error('Message content or media is required')
      }

      if (!params.sessionId) {
        throw new Error('WhatsApp session not found')
      }

      // Save message to database first
      const messageData = {
        conversation_id: params.conversationId,
        sender_type: 'agent',
        sender_id: params.userId,
        content: params.content,
        is_from_me: true,
        status: 'sent',
        tenant_id: this.defaultTenantId,
        created_at: new Date().toISOString(),
        // Create temporary raw_message structure for immediate quoting
        // This will be updated with actual WhatsApp message ID later by worker
        metadata: {
          raw_message: {
            key: {
              id: `temp_${Date.now()}`, // Temporary ID, will be replaced
              fromMe: true,
              remoteJid: params.whatsappNumber
            },
            message: {
              conversation: params.content
            },
            messageTimestamp: Math.floor(Date.now() / 1000)
          }
        }
      }

      // @ts-ignore
      const { data: savedMessage, error: dbError } = await this.supabase
        .from('messages')
        .insert(messageData)
        .select()
        .single()

      if (dbError) {
        this.handleError(dbError, 'MessageService.sendMessage.saveToDb')
      }

      // Send via WhatsApp service
      try {
        const response = await fetch(`${this.serviceUrl}/api/send-message`, {
          method: 'POST',
          headers: this.getDefaultHeaders(),
          body: JSON.stringify({
            sessionId: params.sessionId,
            to: params.whatsappNumber,
            message: params.content,
            conversationId: params.conversationId,
            messageId: savedMessage.id,
          }),
        })

        const result = await response.json()

        if (!result.success) {
          throw new Error(result.error || 'Failed to send message')
        }

        // Update message status to sent
        // @ts-ignore
        await this.supabase
          .from('messages')
          .update({
            status: 'sent',
            whatsapp_message_id: result.messageId,
            updated_at: new Date().toISOString(),
          })
          .eq('id', savedMessage.id)

        // Update conversation last_message
        // @ts-ignore
        await this.supabase
          .from('conversations')
          .update({
            last_message: params.content,
            last_message_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', params.conversationId)

        invalidateInboxCache()
        return {
          success: true,
          messageId: savedMessage.id,
          whatsappMessageId: result.messageId,
        }
      } catch (whatsappError: any) {
        // Update message status to failed
        // @ts-ignore
        await this.supabase
          .from('messages')
          .update({
            status: 'failed',
            updated_at: new Date().toISOString(),
          })
          .eq('id', savedMessage.id)

        invalidateInboxCache()
        throw whatsappError
      }
    } catch (error) {
      this.handleError(error, 'MessageService.sendMessage')
    }
  }

  /**
   * Translate message
   */
  async translateMessage(content: string, targetLanguage: string = 'id') {
    try {
      this.log('MessageService', 'Translating message', { targetLanguage })

      // Call translation API
      const response = await fetch('/api/translate', {
        method: 'POST',
        headers: this.getDefaultHeaders(),
        body: JSON.stringify({
          text: content,
          targetLang: targetLanguage,
        }),
      })

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.error || 'Translation request failed')
      }

      const result = await response.json()

      if (result.error) {
        throw new Error(result.error)
      }

      return result.translatedText
    } catch (error: any) {
      console.error('Translation error:', error)
      // Return original text if translation fails
      return content
    }
  }

  /**
   * Mark messages as read
   */
  async markMessagesAsRead(conversationId: string) {
    try {
      this.log('MessageService', 'Marking messages as read', { conversationId })

      // @ts-ignore
      const { error } = await this.supabase
        .from('messages')
        .update({
          read_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('conversation_id', conversationId)
        .eq('is_from_me', false)
        .is('read_at', null)

      if (error) {
        this.handleError(error, 'MessageService.markMessagesAsRead')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'MessageService.markMessagesAsRead')
    }
  }

  /**
   * Get message statistics
   */
  async getMessageStats(conversationId: string) {
    try {
      this.log('MessageService', 'Getting message stats', { conversationId })

      const messages = await this.getMessages(conversationId)

      return {
        total: messages.length,
        incoming: messages.filter(m => !m.is_from_me).length,
        outgoing: messages.filter(m => m.is_from_me).length,
        unread: messages.filter(m => !m.is_from_me && !m.read_at).length,
        byStatus: {
          pending: messages.filter(m => m.status === 'pending').length,
          sent: messages.filter(m => m.status === 'sent').length,
          delivered: messages.filter(m => m.status === 'delivered').length,
          read: messages.filter(m => m.status === 'read').length,
          failed: messages.filter(m => m.status === 'failed').length,
        },
      }
    } catch (error) {
      this.handleError(error, 'MessageService.getMessageStats')
    }
  }

  /**
   * Delete message
   */
  async deleteMessage(messageId: string) {
    try {
      this.log('MessageService', 'Deleting message', { messageId })

      const { error } = await this.supabase
        .from('messages')
        .delete()
        .eq('id', messageId)

      if (error) {
        this.handleError(error, 'MessageService.deleteMessage')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'MessageService.deleteMessage')
    }
  }

  /**
   * Search messages
   */
  async searchMessages(conversationId: string, query: string) {
    return withInboxCache(inboxCacheKey('search', conversationId, query), () => this.querySearchMessages(conversationId, query))
  }

  private async querySearchMessages(conversationId: string, query: string) {
    try {
      this.log('MessageService', 'Searching messages', { conversationId, query })

      const safe = query.replace(/[%_\\,]/g, ' ').trim().slice(0, 80)
      const { data, error } = await this.supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .ilike('content', `%${safe}%`)
        .order('created_at', { ascending: false })
        .limit(100)

      if (error) {
        this.handleError(error, 'MessageService.searchMessages')
      }

      return data || []
    } catch (error) {
      this.handleError(error, 'MessageService.searchMessages')
    }
  }
}

// Export singleton instance
export const messageService = new MessageService()
