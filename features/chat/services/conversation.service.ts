// Conversation service - handles conversation business logic
import { BaseService } from './base.service'
import type { UserRole } from '@/lib/rbac/chat-permissions'
import { canViewConversation } from '@/lib/rbac/chat-permissions'
import {
  inboxCacheKey,
  inboxListLimit,
  invalidateInboxCache,
  sanitizeInboxSearch,
  withInboxCache,
} from '@/lib/cache/inbox-cache'

export interface ConversationFilters {
  status?: 'open' | 'closed'
  assignedTo?: string | null
  workflowStatus?: 'incoming' | 'waiting' | 'in_progress' | 'done'
  searchQuery?: string
  /** Recent chats to return. Defaults to INBOX_LIST_LIMIT (200, max 500). */
  limit?: number
  /** Accepted from the API. Row visibility stays with RLS, same as before. */
  tenantId?: string
}

const CONVERSATION_LIST_SELECT = `
  *,
  contact:contacts!inner(id, name, phone_number, email, metadata),
  whatsapp_session:whatsapp_sessions(id, phone_number, session_name, status),
  assigned_agent:profiles!conversations_assigned_to_fkey(id, full_name, email),
  labels:conversation_labels(
    id,
    label:labels(id, name, color)
  )
`

function agentVisibilityFilter(userId: string): string {
  return `and(assigned_to.eq.${userId}),and(assigned_to.is.null,workflow_status.in.(incoming,waiting))`
}

export class ConversationService extends BaseService {
  /**
   * Get conversations based on user role and filters
   */
  async getConversations(
    userId: string,
    role: UserRole,
    filters?: ConversationFilters
  ) {
    const limit = filters?.limit ?? inboxListLimit()
    const search = filters?.searchQuery?.trim() || ''
    const key = inboxCacheKey(
      'list',
      userId,
      role,
      filters?.status || '',
      filters?.assignedTo === undefined ? '' : filters.assignedTo,
      filters?.workflowStatus || '',
      search,
      limit
    )

    return withInboxCache(key, () => this.queryConversations(userId, role, filters, limit))
  }

  private async queryConversations(
    userId: string,
    role: UserRole,
    filters: ConversationFilters | undefined,
    limit: number
  ) {
    try {
      this.log('ConversationService', 'Getting conversations', { userId, role, filters, limit })

      const safeSearch = sanitizeInboxSearch(filters?.searchQuery)
      let contactIds: string[] = []
      if (safeSearch) {
        const { data: matchedContacts, error: contactError } = await this.supabase
          .from('contacts')
          .select('id')
          .or(`name.ilike.%${safeSearch}%,phone_number.ilike.%${safeSearch}%`)
          .limit(100)

        if (contactError) {
          this.handleError(contactError, 'ConversationService.getConversations.searchContacts')
        }
        contactIds = (matchedContacts || []).map((contact: { id: string }) => contact.id)
      }

      let query = this.supabase
        .from('conversations')
        .select(CONVERSATION_LIST_SELECT)

      // Apply role-based filtering
      if (role === 'agent') {
        // Agents see:
        // 1. Conversations assigned to them
        // 2. Unassigned conversations (incoming/waiting status only)
        query = query.or(agentVisibilityFilter(userId))
      }
      // Owners and supervisors see all (no filter)

      // Apply additional filters
      if (filters?.status) {
        query = query.eq('status', filters.status)
      }

      if (filters?.assignedTo !== undefined) {
        if (filters.assignedTo === null) {
          query = query.is('assigned_to', null)
        } else {
          query = query.eq('assigned_to', filters.assignedTo)
        }
      }

      if (filters?.workflowStatus) {
        query = query.eq('workflow_status', filters.workflowStatus)
      }

      if (safeSearch) {
        const parts = [`last_message.ilike.%${safeSearch}%`]
        if (contactIds.length > 0) {
          parts.push(`contact_id.in.(${contactIds.join(',')})`)
        }
        query = query.or(parts.join(','))
      }

      // Newest activity first, bounded so the inbox does not load every chat.
      query = query.order('last_message_at', { ascending: false }).limit(limit)

      const { data, error } = await query

      if (error) {
        this.handleError(error, 'ConversationService.getConversations')
      }

      // Filter by permission (additional security layer)
      const filtered = (data || []).filter((conv: any) =>
        canViewConversation(role, userId, conv)
      )

      // Keep the original substring match on top of the SQL prefilter.
      if (filters?.searchQuery?.trim()) {
        const needle = filters.searchQuery.trim().toLowerCase()
        return filtered.filter((conv: any) =>
          conv.contact?.name?.toLowerCase().includes(needle) ||
          conv.contact?.phone_number?.includes(needle) ||
          conv.last_message?.toLowerCase().includes(needle)
        )
      }

      return filtered
    } catch (error) {
      this.handleError(error, 'ConversationService.getConversations')
    }
  }

  /**
   * Get single conversation by ID
   */
  async getConversationById(conversationId: string) {
    return withInboxCache(inboxCacheKey('conversation', conversationId), async () => {
      try {
        this.log('ConversationService', 'Getting conversation', { conversationId })

        const { data, error } = await this.supabase
          .from('conversations')
          .select(`
            *,
            contact:contacts!inner(id, name, phone_number, email, metadata),
            whatsapp_session:whatsapp_sessions(id, phone_number, session_name, status),
            assigned_agent:profiles!conversations_assigned_to_fkey(id, full_name, email)
          `)
          .eq('id', conversationId)
          .single()

        if (error) {
          this.handleError(error, 'ConversationService.getConversationById')
        }

        return data
      } catch (error) {
        this.handleError(error, 'ConversationService.getConversationById')
      }
    })
  }

  /**
   * Mark conversation as read
   */
  async markAsRead(conversationId: string) {
    try {
      this.log('ConversationService', 'Marking as read', { conversationId })

      // @ts-ignore
      const { error } = await this.supabase
        .from('conversations')
        .update({
          read_status: 'read',
          unread_count: 0,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)

      if (error) {
        this.handleError(error, 'ConversationService.markAsRead')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'ConversationService.markAsRead')
    }
  }

  /**
   * Close conversation
   */
  async closeConversation(conversationId: string, userId: string) {
    try {
      this.log('ConversationService', 'Closing conversation', { conversationId, userId })

      // @ts-ignore
      const { error } = await this.supabase
        .from('conversations')
        .update({
          status: 'closed',
          closed_at: new Date().toISOString(),
          closed_by: userId,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)

      if (error) {
        this.handleError(error, 'ConversationService.closeConversation')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'ConversationService.closeConversation')
    }
  }

  /**
   * Pick conversation (agent self-assign)
   */
  async pickConversation(conversationId: string, agentId: string) {
    try {
      this.log('ConversationService', 'Picking conversation', { conversationId, agentId })

      // @ts-ignore
      const { error } = await this.supabase
        .from('conversations')
        .update({
          assigned_to: agentId,
          assignment_method: 'manual',
          workflow_status: 'waiting',
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)
        .is('assigned_to', null) // Only pick if unassigned

      if (error) {
        this.handleError(error, 'ConversationService.pickConversation')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'ConversationService.pickConversation')
    }
  }

  /**
   * Assign conversation to agent (owner action)
   */
  async assignConversation(conversationId: string, agentId: string) {
    try {
      this.log('ConversationService', 'Assigning conversation', { conversationId, agentId })

      // @ts-ignore
      const { error } = await this.supabase
        .from('conversations')
        .update({
          assigned_to: agentId,
          assignment_method: 'manual',
          workflow_status: 'waiting',
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)

      if (error) {
        this.handleError(error, 'ConversationService.assignConversation')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'ConversationService.assignConversation')
    }
  }

  /**
   * Handover conversation to another agent
   */
  async handoverConversation(
    conversationId: string,
    fromAgentId: string,
    toAgentId: string,
    reason?: string
  ) {
    try {
      this.log('ConversationService', 'Handing over conversation', {
        conversationId,
        fromAgentId,
        toAgentId,
        reason,
      })

      // Update conversation
      // @ts-ignore
      const { error: updateError } = await this.supabase
        .from('conversations')
        .update({
          assigned_to: toAgentId,
          assignment_method: 'manual',
          workflow_status: 'waiting',
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)
        .eq('assigned_to', fromAgentId) // Only if currently assigned to fromAgent

      if (updateError) {
        this.handleError(updateError, 'ConversationService.handoverConversation')
      }

      // Log handover for tracking
      // @ts-ignore
      const { error: logError } = await this.supabase
        .from('handover_logs')
        .insert({
          conversation_id: conversationId,
          from_agent_id: fromAgentId,
          to_agent_id: toAgentId,
          reason: reason || null,
          handover_at: new Date().toISOString(),
          tenant_id: this.defaultTenantId,
        })

      if (logError) {
        console.error('Failed to log handover:', logError)
        // Don't throw error, handover already succeeded
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'ConversationService.handoverConversation')
    }
  }

  /**
   * Update workflow status
   */
  async updateWorkflowStatus(
    conversationId: string,
    status: 'incoming' | 'waiting' | 'in_progress' | 'done',
    userId: string
  ) {
    try {
      this.log('ConversationService', 'Updating workflow status', {
        conversationId,
        status,
        userId,
      })

      // @ts-ignore
      const { error } = await this.supabase
        .from('conversations')
        .update({
          workflow_status: status,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)

      if (error) {
        this.handleError(error, 'ConversationService.updateWorkflowStatus')
      }

      invalidateInboxCache()
      return true
    } catch (error) {
      this.handleError(error, 'ConversationService.updateWorkflowStatus')
    }
  }

  /**
   * Get conversation statistics
   */
  async getConversationStats(userId: string, role: UserRole) {
    return withInboxCache(inboxCacheKey('unread', userId, role), async () => {
      try {
        this.log('ConversationService', 'Getting conversation stats', { userId, role })

        // Slim columns only. The chat list query joins contacts, labels, and
        // agents; counting from that payload loaded the whole inbox twice.
        let query = this.supabase
          .from('conversations')
          .select('id, status, assigned_to, unread_count, workflow_status, read_status')

        if (role === 'agent') {
          query = query.or(agentVisibilityFilter(userId))
        }

        const { data, error } = await query

        if (error) {
          this.handleError(error, 'ConversationService.getConversationStats')
        }

        const conversations = data || []

        return {
          total: conversations.length,
          open: conversations.filter((c: any) => c.status === 'open').length,
          closed: conversations.filter((c: any) => c.status === 'closed').length,
          unassigned: conversations.filter((c: any) => !c.assigned_to).length,
          assigned: conversations.filter((c: any) => c.assigned_to === userId).length,
          unread: conversations.filter((c: any) => c.unread_count > 0).length,
          byWorkflowStatus: {
            incoming: conversations.filter((c: any) => c.workflow_status === 'incoming').length,
            waiting: conversations.filter((c: any) => c.workflow_status === 'waiting').length,
            in_progress: conversations.filter((c: any) => c.workflow_status === 'in_progress').length,
            done: conversations.filter((c: any) => c.workflow_status === 'done').length,
          },
        }
      } catch (error) {
        this.handleError(error, 'ConversationService.getConversationStats')
      }
    })
  }

  /**
   * Get handover statistics for an agent
   */
  async getHandoverStats(agentId: string, dateFrom?: Date, dateTo?: Date) {
    try {
      this.log('ConversationService', 'Getting handover stats', { agentId, dateFrom, dateTo })

      let query = this.supabase
        .from('handover_logs')
        .select(`
          *,
          from_agent:profiles!handover_logs_from_agent_id_fkey(id, full_name, email),
          to_agent:profiles!handover_logs_to_agent_id_fkey(id, full_name, email),
          conversation:conversations(id, contact:contacts(name, phone_number))
        `)

      // Filter by agent (either from or to)
      query = query.or(`from_agent_id.eq.${agentId},to_agent_id.eq.${agentId}`)

      // Apply date filters
      if (dateFrom) {
        query = query.gte('handover_at', dateFrom.toISOString())
      }
      if (dateTo) {
        query = query.lte('handover_at', dateTo.toISOString())
      }

      query = query.order('handover_at', { ascending: false })

      const { data, error } = await query

      if (error) {
        this.handleError(error, 'ConversationService.getHandoverStats')
      }

      const handovers = data || []

      // Calculate statistics
      const handedOver = handovers.filter(h => h.from_agent_id === agentId)
      const received = handovers.filter(h => h.to_agent_id === agentId)

      return {
        total: handovers.length,
        handedOver: handedOver.length,
        received: received.length,
        handedOverList: handedOver,
        receivedList: received,
        allHandovers: handovers,
      }
    } catch (error) {
      this.handleError(error, 'ConversationService.getHandoverStats')
    }
  }

  /**
   * Get handover history for a conversation
   */
  async getConversationHandoverHistory(conversationId: string) {
    try {
      this.log('ConversationService', 'Getting conversation handover history', { conversationId })

      const { data, error } = await this.supabase
        .from('handover_logs')
        .select(`
          *,
          from_agent:profiles!handover_logs_from_agent_id_fkey(id, full_name, email),
          to_agent:profiles!handover_logs_to_agent_id_fkey(id, full_name, email)
        `)
        .eq('conversation_id', conversationId)
        .order('handover_at', { ascending: false })

      if (error) {
        this.handleError(error, 'ConversationService.getConversationHandoverHistory')
      }

      return data || []
    } catch (error) {
      this.handleError(error, 'ConversationService.getConversationHandoverHistory')
    }
  }
}

// Export singleton instance
export const conversationService = new ConversationService()
