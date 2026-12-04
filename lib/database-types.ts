export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  public: {
    Tables: {
      contact_match_quota: {
        Row: {
          checked: number
          user_id: string
          window_start: string
        }
        Insert: {
          checked?: number
          user_id: string
          window_start?: string
        }
        Update: {
          checked?: number
          user_id?: string
          window_start?: string
        }
        Relationships: [
          {
            foreignKeyName: "contact_match_quota_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: true
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      debug_prompts: {
        Row: {
          enabled: boolean
          link: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          enabled?: boolean
          link?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          enabled?: boolean
          link?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "debug_prompts_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: true
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      friend_requests: {
        Row: {
          created_at: string
          id: string
          receiver_id: string
          sender_id: string
          status: Database["public"]["Enums"]["friend_request_status"]
          updated_at: string
        }
        Insert: {
          created_at?: string
          id?: string
          receiver_id: string
          sender_id: string
          status?: Database["public"]["Enums"]["friend_request_status"]
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          receiver_id?: string
          sender_id?: string
          status?: Database["public"]["Enums"]["friend_request_status"]
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "friend_requests_receiver_profiles_fkey"
            columns: ["receiver_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "friend_requests_sender_profiles_fkey"
            columns: ["sender_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      friends: {
        Row: {
          time_added: string
          user_id_a: string
          user_id_b: string
        }
        Insert: {
          time_added?: string
          user_id_a: string
          user_id_b: string
        }
        Update: {
          time_added?: string
          user_id_a?: string
          user_id_b?: string
        }
        Relationships: [
          {
            foreignKeyName: "friends_user_id_a_profiles_fkey"
            columns: ["user_id_a"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "friends_user_id_b_profiles_fkey"
            columns: ["user_id_b"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      game_chat_reads: {
        Row: {
          game_id: string
          last_read_at: string
          user_id: string
        }
        Insert: {
          game_id: string
          last_read_at?: string
          user_id: string
        }
        Update: {
          game_id?: string
          last_read_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "game_chat_reads_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: false
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "game_chat_reads_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      game_locks: {
        Row: {
          expires_at: string
          game_id: string
          token: string
        }
        Insert: {
          expires_at: string
          game_id: string
          token: string
        }
        Update: {
          expires_at?: string
          game_id?: string
          token?: string
        }
        Relationships: [
          {
            foreignKeyName: "game_locks_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: true
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
        ]
      }
      game_messages: {
        Row: {
          body: string
          created_at: string
          game_id: string
          id: string
          reactions: Json
          reply_to: string | null
          sender: string
        }
        Insert: {
          body: string
          created_at?: string
          game_id: string
          id?: string
          reactions?: Json
          reply_to?: string | null
          sender: string
        }
        Update: {
          body?: string
          created_at?: string
          game_id?: string
          id?: string
          reactions?: Json
          reply_to?: string | null
          sender?: string
        }
        Relationships: [
          {
            foreignKeyName: "game_messages_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: false
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "game_messages_reply_to_fkey"
            columns: ["reply_to"]
            isOneToOne: false
            referencedRelation: "game_messages"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "game_messages_sender_fkey"
            columns: ["sender"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      game_pins: {
        Row: {
          created_at: string
          game_id: string
          user_id: string
        }
        Insert: {
          created_at?: string
          game_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          game_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "game_pins_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: false
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "game_pins_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      game_requests: {
        Row: {
          config: Json
          created_at: string
          id: string
          invited: Json
          proposer: string
        }
        Insert: {
          config: Json
          created_at?: string
          id?: string
          invited: Json
          proposer: string
        }
        Update: {
          config?: Json
          created_at?: string
          id?: string
          invited?: Json
          proposer?: string
        }
        Relationships: [
          {
            foreignKeyName: "game_requests_proposer_profiles_fkey"
            columns: ["proposer"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      game_results: {
        Row: {
          bonus: string | null
          completed_at: string
          curse: string | null
          forfeit: boolean
          game_id: string
          offered_bonuses: string[] | null
          offered_curses: string[] | null
          placement: number
          player_count: number
          player_index: number
          points: number
          turns: number
          user_id: string
          won: boolean
        }
        Insert: {
          bonus?: string | null
          completed_at?: string
          curse?: string | null
          forfeit?: boolean
          game_id: string
          offered_bonuses?: string[] | null
          offered_curses?: string[] | null
          placement: number
          player_count: number
          player_index: number
          points: number
          turns: number
          user_id: string
          won: boolean
        }
        Update: {
          bonus?: string | null
          completed_at?: string
          curse?: string | null
          forfeit?: boolean
          game_id?: string
          offered_bonuses?: string[] | null
          offered_curses?: string[] | null
          placement?: number
          player_count?: number
          player_index?: number
          points?: number
          turns?: number
          user_id?: string
          won?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "game_results_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: false
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "game_results_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      game_states: {
        Row: {
          caravan_edges: Json | null
          caravan_vertices: Json | null
          current_turn: number | null
          dev_deck: Json
          edges: Json
          end_turn_undo: Json | null
          fence_tokens: Json | null
          game_id: string
          hexes: Json
          largest_army: number | null
          longest_road: number | null
          phase: Json
          players: Json
          ports: Json | null
          robber: string
          round: number
          turn_batch_undo: Json | null
          updated_at: string
          variant: string
          vertices: Json
        }
        Insert: {
          caravan_edges?: Json | null
          caravan_vertices?: Json | null
          current_turn?: number | null
          dev_deck: Json
          edges?: Json
          end_turn_undo?: Json | null
          fence_tokens?: Json | null
          game_id: string
          hexes: Json
          largest_army?: number | null
          longest_road?: number | null
          phase: Json
          players: Json
          ports?: Json | null
          robber: string
          round: number
          turn_batch_undo?: Json | null
          updated_at?: string
          variant: string
          vertices?: Json
        }
        Update: {
          caravan_edges?: Json | null
          caravan_vertices?: Json | null
          current_turn?: number | null
          dev_deck?: Json
          edges?: Json
          end_turn_undo?: Json | null
          fence_tokens?: Json | null
          game_id?: string
          hexes?: Json
          largest_army?: number | null
          longest_road?: number | null
          phase?: Json
          players?: Json
          ports?: Json | null
          robber?: string
          round?: number
          turn_batch_undo?: Json | null
          updated_at?: string
          variant?: string
          vertices?: Json
        }
        Relationships: [
          {
            foreignKeyName: "game_states_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: true
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
        ]
      }
      games: {
        Row: {
          colors: string[]
          completed_at: string | null
          config: Json
          created_at: string
          deadline_at: string | null
          end_votes: string[]
          events: Json[]
          forfeits: string[]
          id: string
          participants: string[]
          player_order: string[]
          status: string
          timed_out: string[]
          timeout_warned: number
          winner: number | null
        }
        Insert: {
          colors?: string[]
          completed_at?: string | null
          config: Json
          created_at?: string
          deadline_at?: string | null
          end_votes?: string[]
          events?: Json[]
          forfeits?: string[]
          id?: string
          participants: string[]
          player_order?: string[]
          status?: string
          timed_out?: string[]
          timeout_warned?: number
          winner?: number | null
        }
        Update: {
          colors?: string[]
          completed_at?: string | null
          config?: Json
          created_at?: string
          deadline_at?: string | null
          end_votes?: string[]
          events?: Json[]
          forfeits?: string[]
          id?: string
          participants?: string[]
          player_order?: string[]
          status?: string
          timed_out?: string[]
          timeout_warned?: number
          winner?: number | null
        }
        Relationships: []
      }
      profiles: {
        Row: {
          avatar_path: string | null
          color_prefs: Json
          contacts_onboarded_at: string | null
          created_at: string
          dev: boolean
          game_defaults: Json
          id: string
          notification_prefs: Json
          play_prefs: Json
          spectating: string[]
          updated_at: string
          username: string
        }
        Insert: {
          avatar_path?: string | null
          color_prefs?: Json
          contacts_onboarded_at?: string | null
          created_at?: string
          dev?: boolean
          game_defaults?: Json
          id: string
          notification_prefs?: Json
          play_prefs?: Json
          spectating?: string[]
          updated_at?: string
          username: string
        }
        Update: {
          avatar_path?: string | null
          color_prefs?: Json
          contacts_onboarded_at?: string | null
          created_at?: string
          dev?: boolean
          game_defaults?: Json
          id?: string
          notification_prefs?: Json
          play_prefs?: Json
          spectating?: string[]
          updated_at?: string
          username?: string
        }
        Relationships: []
      }
      push_tokens: {
        Row: {
          platform: string
          token: string
          updated_at: string
          user_id: string
        }
        Insert: {
          platform: string
          token: string
          updated_at?: string
          user_id: string
        }
        Update: {
          platform?: string
          token?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "push_tokens_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      unseen_declined_requests: {
        Row: {
          created_at: string
          request_id: string
          user_id: string
        }
        Insert: {
          created_at?: string
          request_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          request_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "unseen_declined_requests_request_id_fkey"
            columns: ["request_id"]
            isOneToOne: false
            referencedRelation: "game_requests"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "unseen_declined_requests_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      unseen_game_results: {
        Row: {
          created_at: string
          game_id: string
          user_id: string
        }
        Insert: {
          created_at?: string
          game_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          game_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "unseen_game_results_game_id_fkey"
            columns: ["game_id"]
            isOneToOne: false
            referencedRelation: "games"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "unseen_game_results_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      card_stats: {
        Row: {
          card_id: string | null
          games: number | null
          keeps: number | null
          kind: string | null
          offers: number | null
          played_games: number | null
          points_sum: number | null
          size: string | null
          wins: number | null
        }
        Relationships: []
      }
    }
    Functions: {
      accept_friend_request: {
        Args: { request_id: string }
        Returns: undefined
      }
      acquire_game_lock: {
        Args: { p_game_id: string; p_token: string; p_ttl_ms: number }
        Returns: boolean
      }
      match_contacts: {
        Args: { p_include_dev?: boolean; p_phones: string[] }
        Returns: {
          avatar_path: string
          contact_index: number
          id: string
          updated_at: string
          username: string
        }[]
      }
      release_game_lock: {
        Args: { p_game_id: string; p_token: string }
        Returns: undefined
      }
      set_chat_reaction: {
        Args: {
          p_emoji: string
          p_message_id: string
          p_on: boolean
          p_user_id: string
        }
        Returns: Json
      }
      unread_chat_games: {
        Args: never
        Returns: string[]
      }
    }
    Enums: {
      friend_request_status: "pending" | "accepted" | "rejected"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      friend_request_status: ["pending", "accepted", "rejected"],
    },
  },
} as const
