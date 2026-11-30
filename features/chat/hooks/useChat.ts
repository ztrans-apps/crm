// Main chat logic hook
import { useState, useEffect, useCallback, useRef } from 'react'
import { io, Socket } from 'socket.io-client'
import { UserRole, canViewConversation, getUserRole } from '@/lib/rbac/chat-permissions'
import { chatService } from '../services'
import { createClient } from '@/lib/supabase/client'
import { invalidateInboxCache } from '@/lib/cache/inbox-cache'

function isSecurePage(): boolean {
  return typeof window !== 'undefined' && window.location.protocol === 'https:'
}

function canUseBrowserSocket(serviceUrl: string): boolean {
  // Browsers block HTTP (and ws://) from HTTPS pages (Mixed Content).
  if (isSecurePage() && serviceUrl.startsWith('http://')) {
    return false
  }
  return true
}

export function useChat() {
  const supabase = createClient()
  const socketRef = useRef<Socket | null>(null)
  const serviceUrl = process.env.NEXT_PUBLIC_WHATSAPP_SERVICE_URL || 'http://localhost:3001'
  
  const [conversations, setConversations] = useState<any[]>([])
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [userRole, setUserRole] = useState<UserRole>('agent')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const searchQueryRef = useRef(searchQuery)
  searchQueryRef.current = searchQuery
  const searchEffectReady = useRef(false)

  const selectedConversation = conversations.find(c => c.id === selectedConversationId)

  const filteredConversations = conversations.filter(conv => {
    if (!searchQuery) return true
    const query = searchQuery.toLowerCase()
    return (
      conv.contact?.name?.toLowerCase().includes(query) ||
      conv.contact?.phone_number?.includes(query) ||
      conv.last_message?.toLowerCase().includes(query)
    )
  })

  // Initialize chat
  const initializeChat = useCallback(async () => {
    try {
      setLoading(true)
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) {
        console.error('No user found')
        return
      }

      setUserId(user.id)

      // Get user role from RBAC system
      const role = await getUserRole(user.id)
      setUserRole(role)

      // Use service to get session
      const session = await chatService.getActiveSession(user.id, role)
      
      if (session) {
        // @ts-ignore
        setSessionId(session.id)
      } else {
        console.warn('❌ No active WhatsApp session found')
      }

      await loadConversations(user.id, role)
    } catch (error) {
      console.error('Error initializing chat:', error)
    } finally {
      setLoading(false)
    }
  }, [supabase])

  // Load conversations
  const loadConversations = useCallback(async (uid?: string, role?: UserRole) => {
    try {
      const currentUserId = uid || userId
      const currentRole = role || userRole
      
      if (!currentUserId) return

      const query = searchQueryRef.current.trim()
      // Use service to get conversations. Search hits the database so older
      // chats outside the recent page are still findable.
      const data = await chatService.conversations.getConversations(currentUserId, currentRole, {
        searchQuery: query || undefined,
      })

      if (data) {
        // Filter by permission
        const filtered = data.filter(conv => 
          canViewConversation(currentRole, currentUserId, conv)
        )
        
        setConversations(filtered)
      }
    } catch (error) {
      console.error('Error loading conversations:', error)
    }
  }, [userId, userRole])

  // Setup socket connection and Supabase Realtime
  useEffect(() => {
    let debounceTimer: NodeJS.Timeout
    
    // Health via Next.js proxy (avoids Mixed Content). Socket.IO only when URL is browser-safe.
    const checkServiceAndConnect = async () => {
      try {
        await fetch('/api/whatsapp/service-health', {
          method: 'GET',
          signal: AbortSignal.timeout(5000),
        })

        if (!canUseBrowserSocket(serviceUrl)) {
          // Supabase Realtime below keeps the chat list fresh without Socket.IO.
          return
        }

        socketRef.current = io(serviceUrl, {
          reconnection: true,
          reconnectionDelay: 1000,
          reconnectionAttempts: 3,
          timeout: 5000,
        })

        socketRef.current.on('message', () => {
          clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            invalidateInboxCache()
            loadConversations()
          }, 500)
        })

        socketRef.current.on('message_status', () => {
          clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            invalidateInboxCache()
            loadConversations()
          }, 500)
        })
      } catch {
        // Silent fail — Realtime still handles DB updates
      }
    }

    checkServiceAndConnect()

    // Supabase Realtime for database changes
    const conversationsChannel = supabase
      .channel('conversations-changes')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'conversations'
        },
        () => {
          clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            invalidateInboxCache()
            loadConversations()
          }, 300)
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'conversation_labels'
        },
        () => {
          clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            invalidateInboxCache()
            loadConversations()
          }, 300)
        }
      )
      .subscribe()

    return () => {
      clearTimeout(debounceTimer)
      socketRef.current?.disconnect()
      conversationsChannel.unsubscribe()
    }
  }, [serviceUrl, loadConversations, supabase])

  // Initialize on mount
  useEffect(() => {
    initializeChat()
  }, []) // Remove initializeChat from deps to prevent infinite loop

  // Refresh conversations when userId or userRole changes
  useEffect(() => {
    if (userId && userRole) {
      loadConversations(userId, userRole)
    }
  }, [userId, userRole])

  // Debounced inbox search. The first run is skipped because initializeChat
  // already loaded the list; this only refetches when the query changes.
  useEffect(() => {
    if (!searchEffectReady.current) {
      searchEffectReady.current = true
      return
    }
    const handle = setTimeout(() => {
      if (userId) loadConversations(userId, userRole)
    }, 250)
    return () => clearTimeout(handle)
  }, [searchQuery, userId, userRole, loadConversations])

  const refreshConversations = useCallback(async () => {
    invalidateInboxCache()
    await loadConversations()
  }, [loadConversations])

  return {
    conversations,
    filteredConversations,
    selectedConversation,
    selectedConversationId,
    setSelectedConversationId,
    userId,
    userRole,
    sessionId,
    searchQuery,
    setSearchQuery,
    loading,
    refreshConversations,
  }
}
