import express from "express";
import rateLimit from "express-rate-limit";
import {
  createAuthedSupabaseClient,
  supabase,
  supabaseAdmin,
} from "../config/supabase.js";

const router = express.Router();

const saveSquadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: "Too many requests. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

// ==========================================
// HELPER: FILTER OUT SUSPENDED STUDENTS
// ==========================================
const filterSuspendedStudents = (students) => {
  return students.filter((student) => !student.is_suspended);
};

const requireAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized: Missing token" });
    }

    const token = authHeader.split(" ")[1];

    // Verify token using imported supabase client
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser(token);

    if (error || !user) {
      return res.status(401).json({ error: "Unauthorized: Invalid token" });
    }

    req.user = user;
    // Attach authed client so queries run with the user's RLS context
    req.authedSupabase = createAuthedSupabaseClient(token);
    next();
  } catch (err) {
    return res.status(401).json({ error: "Authentication failed" });
  }
};

// Role guard: mentor-only routes reject students (and role-less accounts)
// with 403 instead of leaking data. Role is provisioned server-side into
// app_metadata.role (domain-based SQL/auth function) — only app_metadata is
// trusted here. user_metadata is self-writable by any authenticated user
// (supabase.auth.updateUser), so reading it first would allow any student
// to self-promote to mentor (verified by live test 2026-09-28).
const requireRole = (...allowedRoles) => (req, res, next) => {
  const role = req.user?.app_metadata?.role ?? null;
  if (!role || !allowedRoles.includes(role)) {
    return res.status(403).json({ error: "Forbidden: insufficient role" });
  }
  next();
};

const requireMentor = requireRole("mentor");

function practiceTopicReviewSetupError(error) {
  const message = String(error?.message || "");
  const missingSchema =
    error?.code === "42P01" ||
    error?.code === "42883" ||
    error?.code === "PGRST202" ||
    error?.code === "PGRST205" ||
    message.includes("practice_topic_reviews") ||
    message.includes("practice_topic_order") ||
    message.includes("review_practice_topic_request");

  return missingSchema
    ? "Topic reviews are not set up in Supabase yet. Run docs/practise_topic_review_migration.sql after the practice-progress migration."
    : null;
}

function isMissingProgressColumnError(error) {
  const message = String(error?.message || "");
  return error?.code === "42703" ||
    error?.code === "PGRST204" ||
    message.includes("final_belt_levels") ||
    message.includes("final_belt_levels_updated_at");
}

async function loadPracticeProgressRows(db, studentIds, fields = "user_id, problem_progress") {
  const extendedFields = `${fields}, final_belt_levels, final_belt_levels_updated_at`;
  const extended = await db
    .from("practise_progress")
    .select(extendedFields)
    .in("user_id", studentIds);

  if (!extended.error || !isMissingProgressColumnError(extended.error)) {
    return extended;
  }

  const fallback = await db
    .from("practise_progress")
    .select(fields)
    .in("user_id", studentIds);
  if (fallback.error) return fallback;
  return {
    data: (fallback.data || []).map((row) => ({
      ...row,
      final_belt_levels: {},
      final_belt_levels_updated_at: null,
    })),
    error: null,
  };
}

async function getMentorPracticeReviewAssignments(db, mentorUserId) {
  const [
    { data: directAssignments, error: assignmentError },
    { data: mentorSquads, error: squadError },
  ] = await Promise.all([
    db
      .from("squad_students")
      .select("squad_id, student_user_id")
      .eq("mentor_user_id", mentorUserId),
    db
      .from("mentor_squads")
      .select("squad_id")
      .eq("mentor_user_id", mentorUserId),
  ]);

  if (assignmentError) throw assignmentError;
  if (squadError) throw squadError;

  const squadIds = [...new Set((mentorSquads || []).map(({ squad_id }) => String(squad_id)))];
  const squadStudents = squadIds.length
    ? await db
      .from("profiles")
      .select("user_id, squad_id")
      .in("squad_id", squadIds)
    : { data: [], error: null };

  if (squadStudents.error) throw squadStudents.error;

  const assignmentsByStudent = new Map();
  for (const assignment of [
    ...(directAssignments || []),
    ...(squadStudents.data || []).map(({ user_id, squad_id }) => ({
      student_user_id: user_id,
      squad_id,
    })),
  ]) {
    assignmentsByStudent.set(String(assignment.student_user_id), assignment);
  }
  return [...assignmentsByStudent.values()];
}

// ==========================================
// HELPER: NORMALIZE STUDENT ACTIVITY FIELDS
// ==========================================
const normalizeStudentActivity = (profile = {}) => {
  // Activity is derived from last_solved_at only. The stored is_leetcode_active
  // flag uses a 24h window (cron), but the dashboard shows a 7-day "recently
  // active" view, so the flag is intentionally not used here.
  const rawLastSolved =
    profile.last_solved_at ??
    profile.leetcode_last_solved_at ??
    profile.last_solved ??
    profile.last_active_at ??
    profile.updated_at;

  const rawTotalSolved =
    profile.total_solved ??
    profile.totalSolved ??
    profile.leetcode_total_solved ??
    profile.solved_count ??
    0;

  const totalSolved = Number(rawTotalSolved) || 0;
  const hasSolvedProblems = totalSolved > 0;
  const validLastSolved = hasSolvedProblems ? rawLastSolved || null : null;

  let isActive = false;
  if (hasSolvedProblems && validLastSolved) {
    const solvedDate = new Date(validLastSolved);
    if (!isNaN(solvedDate.getTime())) {
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      isActive = solvedDate.getTime() >= sevenDaysAgo;
    }
  }

  // If the raw active flag is true but the student has zero solved problems,
  // it must still be treated as inactive.
  if (!hasSolvedProblems) {
    isActive = false;
  }

  return {
    ...profile,
    id: profile.user_id || profile.id,
    student_user_id: profile.user_id || profile.student_user_id || profile.id,
    name: profile.name || "Unknown",
    email:
      profile.kalvium_email ||
      profile.personal_email ||
      profile.email ||
      "No email",
    avatar_url: profile.avatar_url || null,
    is_leetcode_active: isActive,
    total_solved: totalSolved,
    last_solved_at: validLastSolved,
    leetcode:
      profile.leetcode ||
      profile.leetcode_username ||
      profile.leetcode_handle ||
      null,
    github:
      profile.github ||
      profile.github_username ||
      profile.github_handle ||
      null,
    linkedin: profile.linkedin || profile.linkedin_url || null,
    is_suspended: profile.is_suspended || false,
    suspension_reason: profile.suspension_reason || null,
  };
};

// Helper: Build a lookup map from leetcode_leaderboard data
const createLeaderboardMap = (leaderboardRows = []) => {
  const map = new Map();
  leaderboardRows.forEach((row) => {
    if (row.user_id) map.set(String(row.user_id), row);
    if (row.profile_id) map.set(String(row.profile_id), row);
  });
  return map;
};

// ==========================================
// SQUAD MANAGEMENT ROUTES (mentor_squads & profiles)
// ==========================================

// NEW: GET ALL DISTINCT SQUADS FROM PROFILES TABLE FOR OVERVIEW
router.get("/getsquadsOverview", requireAuth, requireMentor, async (req, res) => {
  try {
    const db = req.authedSupabase;

    const { data, error } = await db
      .from("profiles")
      .select("squad_id")
      .not("squad_id", "is", null);

    if (error) {
      console.error("Fetch Squads Overview Error:", error);
      return res.status(400).json({ error: error.message });
    }

    // Extract distinct non-null squad IDs and sort them
    const uniqueSquads = [...new Set(
      (data || [])
        .map((item) => item.squad_id)
        .filter((id) => id !== null && id !== undefined && String(id).trim() !== "")
    )].sort((a, b) => {
      const numA = Number(a);
      const numB = Number(b);
      if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
      return String(a).localeCompare(String(b));
    });

    return res.status(200).json({
      success: true,
      count: uniqueSquads.length,
      squads: uniqueSquads,
    });
  } catch (error) {
    console.error("Server Error in getsquadsOverview:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/email-notification-preference", requireAuth, requireMentor, async (req, res) => {
  try {
    const { data, error } = await req.authedSupabase
      .from("profiles")
      .select("email_daily_report_enabled")
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) {
      console.error("Fetch email notification preference error:", error);
      return res.status(500).json({ error: "Failed to fetch email preference." });
    }

    return res.status(200).json({
      email_daily_report_enabled: data?.email_daily_report_enabled ?? true,
    });
  } catch (error) {
    console.error("Fetch email notification preference error:", error);
    return res.status(500).json({ error: "Failed to fetch email preference." });
  }
});

router.put("/email-notification-preference", requireAuth, requireMentor, async (req, res) => {
  try {
    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") {
      return res.status(400).json({ error: "enabled must be a boolean." });
    }

    const { data, error } = await req.authedSupabase
      .from("profiles")
      .update({ email_daily_report_enabled: enabled })
      .eq("user_id", req.user.id)
      .select("email_daily_report_enabled")
      .maybeSingle();

    if (error) {
      console.error("Update email notification preference error:", error);
      return res.status(500).json({ error: "Failed to save email preference." });
    }
    if (!data) {
      return res.status(404).json({ error: "Mentor profile not found." });
    }

    return res.status(200).json(data);
  } catch (error) {
    console.error("Update email notification preference error:", error);
    return res.status(500).json({ error: "Failed to save email preference." });
  }
});

router.get("/getsquads", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const db = req.authedSupabase;

    const { data, error } = await db
      .from("mentor_squads")
      .select("squad_id")
      .eq("mentor_user_id", mentorUserId);

    if (error) {
      console.error("Fetch Squads Error:", error);
      return res.status(400).json({ error: error.message });
    }

    const squads = data ? data.map((item) => item.squad_id) : [];

    return res.status(200).json({
      success: true,
      count: squads.length,
      squads,
    });
  } catch (error) {
    console.error("Server Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/savesquad", saveSquadLimiter, requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const { squads } = req.body;

    if (!squads) {
      return res.status(400).json({ error: "Squads field is required" });
    }

    const squadList = Array.isArray(squads) ? squads : [squads];
    const db = req.authedSupabase;

    const { error: deleteError } = await db
      .from("mentor_squads")
      .delete()
      .eq("mentor_user_id", mentorUserId);

    if (deleteError) {
      console.error("Delete Error:", deleteError);
      return res.status(400).json({ error: deleteError.message });
    }

    if (squadList.length > 0) {
      const recordsToInsert = squadList.map((squadId) => ({
        mentor_user_id: mentorUserId,
        squad_id: Number(squadId),
      }));

      const { data, error: insertError } = await db
        .from("mentor_squads")
        .insert(recordsToInsert)
        .select();

      if (insertError) {
        console.error("Insert Error:", insertError);
        return res.status(400).json({ error: insertError.message });
      }

      return res
        .status(200)
        .json({ success: true, message: "Squads saved successfully", data });
    }

    return res.status(200).json({
      success: true,
      message: "All squad assignments cleared",
      data: [],
    });
  } catch (error) {
    console.error("Server Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/students", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const db = req.authedSupabase;
    const requestedSquadId = req.query.squad_id;

    const { data: mentorSquads, error: squadError } = await db
      .from("mentor_squads")
      .select("squad_id")
      .eq("mentor_user_id", mentorUserId);

    if (squadError) {
      console.error("Fetch Mentor Squads Error:", squadError);
      return res.status(400).json({ error: squadError.message });
    }

    const assignedSquadIds = mentorSquads
      ? mentorSquads.map((s) => String(s.squad_id))
      : [];

    if (assignedSquadIds.length === 0) {
      return res.status(200).json({ success: true, count: 0, students: [] });
    }

    let query = db.from("profiles").select("*");

    if (requestedSquadId) {
      const requestedStr = String(requestedSquadId);
      if (!assignedSquadIds.includes(requestedStr)) {
        return res
          .status(403)
          .json({ error: "Forbidden: You are not assigned to this squad" });
      }
      query = query.eq("squad_id", requestedStr);
    } else {
      query = query.in("squad_id", assignedSquadIds);
    }

    const { data: students, error: studentError } = await query;

    if (studentError) {
      console.error("Fetch Students Error:", studentError);
      return res.status(400).json({ error: studentError.message });
    }

    // Fetch matching LeetCode activity stats from leetcode_leaderboard
    const studentUserIds = students
      ? students.map((s) => s.user_id || s.id).filter(Boolean)
      : [];
    const { data: leaderboardData } = await db
      .from("leetcode_leaderboard")
      .select("*")
      .in("user_id", studentUserIds);

    const leaderboardMap = createLeaderboardMap(leaderboardData);

    // Merge profile info with leaderboard stats and normalize
    const mappedStudents = students
      ? students.map((s) => {
          const stats =
            leaderboardMap.get(String(s.user_id)) ||
            leaderboardMap.get(String(s.id)) ||
            {};
          return normalizeStudentActivity({ ...s, ...stats });
        })
      : [];

    return res.status(200).json({
      success: true,
      count: mappedStudents.length,
      students: mappedStudents,
    });
  } catch (error) {
    console.error("Server Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ==========================================
// INDIVIDUAL STUDENT ROUTES (squad_students)
// ==========================================

router.get("/assigned-students", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const db = req.authedSupabase;

    // Step 1: Fetch assignments directly
    const { data: assignments, error: assignError } = await db
      .from("squad_students")
      .select("squad_id, student_user_id, assigned_at")
      .eq("mentor_user_id", mentorUserId);

    if (assignError) {
      console.error("Fetch Assigned Students Error:", assignError);
      return res.status(400).json({ error: assignError.message });
    }

    if (!assignments || assignments.length === 0) {
      return res.status(200).json({ success: true, count: 0, students: [] });
    }

    // Step 2: Extract User IDs and fetch profiles
    const studentIds = assignments.map((a) => a.student_user_id);

    const { data: profiles, error: profileError } = await db
      .from("profiles")
      .select("*")
      .in("user_id", studentIds);

    if (profileError) {
      console.error("Fetch Profiles Error:", profileError);
      return res.status(400).json({ error: profileError.message });
    }

    // Step 3: Fetch activity stats from leetcode_leaderboard
    const { data: leaderboardData } = await db
      .from("leetcode_leaderboard")
      .select("*")
      .in("user_id", studentIds);

    const leaderboardMap = createLeaderboardMap(leaderboardData);

    // Step 4: Merge profiles + leaderboard stats and normalize
    const assignedStudents = assignments.map((assignment) => {
      const profile =
        profiles?.find(
          (p) => String(p.user_id) === String(assignment.student_user_id)
        ) || {};
      const stats =
        leaderboardMap.get(String(assignment.student_user_id)) ||
        leaderboardMap.get(String(profile.id)) ||
        {};

      const mergedData = { ...profile, ...stats };
      const normalized = normalizeStudentActivity(mergedData);

      return {
        ...normalized,
        student_user_id: assignment.student_user_id,
        squad_id: assignment.squad_id || profile.squad_id,
        assigned_at: assignment.assigned_at,
      };
    });

    return res.status(200).json({
      success: true,
      count: assignedStudents.length,
      students: assignedStudents,
    });
  } catch (error) {
    console.error("Server Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/practice-topic-reviews/count", requireAuth, requireMentor, async (req, res) => {
  try {
    const db = req.authedSupabase;
    const assignments = await getMentorPracticeReviewAssignments(db, req.user.id);
    const studentIds = [...new Set(assignments.map(({ student_user_id }) => student_user_id))];
    if (!studentIds.length) return res.status(200).json({ pendingCount: 0 });

    const { count, error } = await db
      .from("practice_topic_reviews")
      .select("id", { count: "exact", head: true })
      .in("student_user_id", studentIds)
      .eq("status", "pending");

    if (error) throw error;
    return res.status(200).json({ pendingCount: count || 0 });
  } catch (error) {
    console.error("Fetch pending practice topic review count error:", error);
    return res.status(500).json({
      error: practiceTopicReviewSetupError(error) || "Could not load pending topic review count.",
    });
  }
});

router.get("/practice-topic-reviews", requireAuth, requireMentor, async (req, res) => {
  try {
    const db = req.authedSupabase;
    const assignments = await getMentorPracticeReviewAssignments(db, req.user.id);
    const assignmentByStudent = new Map(
      assignments.map((assignment) => [
        String(assignment.student_user_id),
        assignment,
      ])
    );
    const studentIds = [...assignmentByStudent.keys()];
    if (!studentIds.length) return res.status(200).json({ requests: [], assignedStudentCount: 0 });

    const reviewFields = "id, student_user_id, belt_id, topic_id, status, mentor_note, reviewed_at, created_at";
    const [
      { data: pendingReviews, error: pendingReviewError },
      { data: reviewHistory, error: reviewHistoryError },
    ] = await Promise.all([
      db
        .from("practice_topic_reviews")
        .select(reviewFields)
        .in("student_user_id", studentIds)
        .eq("status", "pending")
        .order("created_at", { ascending: true }),
      db
        .from("practice_topic_reviews")
        .select(reviewFields)
        .in("student_user_id", studentIds)
        .neq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(200),
    ]);

    if (pendingReviewError) throw pendingReviewError;
    if (reviewHistoryError) throw reviewHistoryError;
    const reviews = [...(pendingReviews || []), ...(reviewHistory || [])];
    if (!reviews?.length) {
      return res.status(200).json({ requests: [], assignedStudentCount: studentIds.length });
    }
    reviews.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));

    const reviewedStudentIds = [...new Set(reviews.map(({ student_user_id }) => String(student_user_id)))];
    const [
      { data: profiles, error: profileError },
      { data: progress, error: progressError },
    ] = await Promise.all([
      db
        .from("profiles")
        .select("user_id, name, kalvium_email, personal_email, avatar_url")
        .in("user_id", reviewedStudentIds),
      loadPracticeProgressRows(db, reviewedStudentIds),
    ]);

    if (profileError) throw profileError;
    if (progressError) throw progressError;

    const profilesByStudent = new Map(
      (profiles || []).map((profile) => [String(profile.user_id), profile])
    );
    const progressByStudent = new Map(
      (progress || []).map((row) => [
        String(row.user_id),
        {
          problem_progress: row.problem_progress || {},
          final_belt_levels: row.final_belt_levels || {},
          final_belt_levels_updated_at: row.final_belt_levels_updated_at || null,
        },
      ])
    );

    return res.status(200).json({
      assignedStudentCount: studentIds.length,
      requests: reviews.map((review) => {
        const studentId = String(review.student_user_id);
        const profile = profilesByStudent.get(studentId) || {};
        const assignment = assignmentByStudent.get(studentId);

        return {
          ...review,
          student_name: profile.name || profile.kalvium_email || profile.personal_email || "Student",
          student_email: profile.kalvium_email || profile.personal_email || "",
          student_avatar: profile.avatar_url || "",
          squad_id: assignment?.squad_id ?? null,
          ...(progressByStudent.get(studentId) || {
            problem_progress: {},
            final_belt_levels: {},
            final_belt_levels_updated_at: null,
          }),
        };
      }),
    });
  } catch (error) {
    console.error("Fetch practice topic reviews error:", error);
    return res.status(500).json({
      error: practiceTopicReviewSetupError(error) || "Could not load practice topic reviews.",
    });
  }
});

router.patch("/practice-topic-reviews/:id", requireAuth, requireMentor, async (req, res) => {
  const { id } = req.params;
  const { decision, mentor_note: mentorNote = "" } = req.body || {};
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(400).json({ error: "Invalid topic review request ID." });
  }
  if (!["approved", "rejected"].includes(decision)) {
    return res.status(400).json({ error: "Decision must be approved or rejected." });
  }

  try {
    const { data: review, error } = await req.authedSupabase.rpc(
      "review_practice_topic_request",
      {
        p_request_id: id,
        p_decision: decision,
        p_mentor_note: typeof mentorNote === "string" ? mentorNote : "",
      }
    );

    if (error) {
      const message = error.message || "Could not update topic review.";
      const setupError = practiceTopicReviewSetupError(error);
      if (setupError) return res.status(503).json({ error: setupError });
      const status = message.includes("not assigned") ? 403
        : message.includes("not found") ? 404
          : error.code === "P0001" ? 409 : 500;
      if (status === 500) console.error("Decide practice topic review error:", error);
      return res.status(status).json({ error: message });
    }

    const { data: progress, error: progressError } = await loadPracticeProgressRows(
      req.authedSupabase,
      [review.student_user_id],
      "user_id"
    ).then((result) => ({
      data: result.data?.[0] || null,
      error: result.error,
    }));
    if (progressError) throw progressError;

    return res.status(200).json({
      success: true,
      review: {
        ...review,
        final_belt_levels: progress?.final_belt_levels || {},
        final_belt_levels_updated_at: progress?.final_belt_levels_updated_at || null,
      },
    });
  } catch (error) {
    console.error("Decide practice topic review error:", error);
    return res.status(500).json({ error: "Could not update topic review." });
  }
});

router.post("/practice-topic-reviews/belt-levels/import", requireAuth, requireMentor, async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length || rows.length > 1000) {
    return res.status(400).json({ error: "Upload between 1 and 1000 student rows." });
  }

  try {
    if (!supabaseAdmin) {
      return res.status(503).json({
        error: "Belt-level imports are unavailable because the server database service is not configured.",
      });
    }

    const assignments = await getMentorPracticeReviewAssignments(req.authedSupabase, req.user.id);
    const assignedIds = new Set(assignments.map(({ student_user_id }) => String(student_user_id)));
    if (!assignedIds.size) {
      return res.status(403).json({ error: "You do not have any assigned students to update." });
    }

    const { data: profiles, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("user_id, kalvium_email, personal_email, name, squad_id")
      .in("user_id", [...assignedIds]);
    if (profileError) throw profileError;

    const profileByEmail = new Map();
    const profileByEmailAndSquad = new Map();
    const profileBySquadAndName = new Map();
    const normalizeEmail = (value) => String(value || "").trim().toLowerCase();
    const normalizeSquad = (value) => String(value || "").replace(/\D/g, "");
    const normalizeName = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
    for (const profile of profiles || []) {
      for (const email of [profile.kalvium_email, profile.personal_email]) {
        const normalizedEmail = normalizeEmail(email);
        if (normalizedEmail) {
          profileByEmail.set(normalizedEmail, profile);
          if (profile.squad_id != null) {
            profileByEmailAndSquad.set(`${normalizedEmail}|${normalizeSquad(profile.squad_id)}`, profile);
          }
        }
      }
      if (profile.squad_id != null && profile.name) {
        profileBySquadAndName.set(
          `${normalizeSquad(profile.squad_id)}|${normalizeName(profile.name)}`,
          profile
        );
      }
    }

    const results = { updated: [], skipped: [], invalid: [] };
    const updatesByStudent = new Map();
    for (const [index, row] of rows.entries()) {
      const email = normalizeEmail(
        row?.email ?? row?.email_id ?? row?.kalvium_email ?? row?.student_email ??
        row?.studentEmail ?? row?.Email ?? ""
      );
      const squad = normalizeSquad(
        row?.squad ?? row?.squad_id ?? row?.squad_number ?? row?.["squad number"] ?? ""
      );
      const studentName = normalizeName(row?.name ?? row?.student_name ?? row?.studentName);
      const sourceTimestamp = row?.assessed_at ?? row?.belt_test_updated_at ??
        row?.updated_at ?? row?.calculated_end_time ?? row?.start_time;
      const rawLevels = row?.final_belt_levels ?? row?.finalBeltLevels ?? row?.["final_belt_levels"];
      let levels = rawLevels;
      if (typeof levels === "string") {
        try {
          levels = JSON.parse(levels);
        } catch {
          results.invalid.push({ row: index + 2, email, reason: "final_belt_levels is not valid JSON." });
          continue;
        }
      }
      if (!email || !levels || Array.isArray(levels) || typeof levels !== "object") {
        results.invalid.push({ row: index + 2, email, reason: "Email and a JSON object in final_belt_levels are required." });
        continue;
      }
      const profile = (
        (email && squad && profileByEmailAndSquad.get(`${email}|${squad}`)) ||
        (email && profileByEmail.get(email)) ||
        (squad && studentName && profileBySquadAndName.get(`${squad}|${studentName}`))
      );
      if (!profile || !assignedIds.has(String(profile.user_id))) {
        results.skipped.push({
          row: index + 2,
          email,
          reason: email || squad ? "Student email/squad does not match an assigned student." : "Email or squad is required.",
        });
        continue;
      }

      const studentKey = String(profile.user_id);
      const existing = updatesByStudent.get(studentKey);
      const candidateTime = Date.parse(sourceTimestamp || "");
      const existingTime = Date.parse(existing?.sourceTimestamp || "");
      const mergedLevels = Object.fromEntries(
        Object.entries({
          ...(existing?.final_belt_levels || {}),
          ...levels,
        }).map(([language, level]) => [
          language,
          Math.max(
            Number(existing?.final_belt_levels?.[language]) || 0,
            Number(level) || 0
          ),
        ])
      );
      updatesByStudent.set(studentKey, {
        user_id: profile.user_id,
        final_belt_levels: mergedLevels,
        sourceTimestamp:
          Number.isFinite(candidateTime) &&
          (!Number.isFinite(existingTime) || candidateTime > existingTime)
            ? new Date(candidateTime).toISOString()
            : (existing?.sourceTimestamp || ""),
        row: index + 2,
        email,
      });
    }

    const updates = [...updatesByStudent.values()].map(({ sourceTimestamp, row, email, ...update }) => ({
      ...update,
      final_belt_levels_updated_at: sourceTimestamp || new Date().toISOString(),
      sourceTimestamp,
      sourceRow: row,
      sourceEmail: email,
    }));

    if (updates.length) {
      const { data: existingProgress, error: existingProgressError } = await supabaseAdmin
        .from("practise_progress")
        .select("user_id, final_belt_levels, final_belt_levels_updated_at")
        .in("user_id", updates.map(({ user_id }) => user_id));
      if (existingProgressError) throw existingProgressError;

      const existingById = new Map(
        (existingProgress || []).map((row) => [String(row.user_id), row])
      );
      const acceptedUpdates = updates.map((candidate) => {
        const existing = existingById.get(String(candidate.user_id));
        const existingLevels = existing?.final_belt_levels || {};
        const mergedLevels = Object.fromEntries(
          Object.entries({
            ...existingLevels,
            ...candidate.final_belt_levels,
          }).map(([language, level]) => [
            language,
            Math.max(
              Number(existingLevels[language]) || 0,
              Number(level) || 0
            ),
          ])
        );
        const existingTime = Date.parse(existing?.final_belt_levels_updated_at || "");
        const candidateTime = Date.parse(candidate.sourceTimestamp || "");
        const latestTimestamp = Number.isFinite(candidateTime) &&
          (!Number.isFinite(existingTime) || candidateTime > existingTime)
          ? candidate.final_belt_levels_updated_at
          : (existing?.final_belt_levels_updated_at || candidate.final_belt_levels_updated_at);
        results.updated.push({
          row: candidate.sourceRow,
          email: candidate.sourceEmail,
        });
        return {
          ...candidate,
          final_belt_levels: mergedLevels,
          final_belt_levels_updated_at: latestTimestamp,
        };
      });
      const updateRows = acceptedUpdates.filter(({ user_id }) =>
        existingById.has(String(user_id))
      );
      const insertRows = acceptedUpdates.filter(({ user_id }) =>
        !existingById.has(String(user_id))
      );

      for (let start = 0; start < updateRows.length; start += 25) {
        const batch = updateRows.slice(start, start + 25);
        const batchResults = await Promise.all(
          batch.map(({ user_id, final_belt_levels, final_belt_levels_updated_at }) =>
            supabaseAdmin
              .from("practise_progress")
              .update({ final_belt_levels, final_belt_levels_updated_at })
              .eq("user_id", user_id)
          )
        );
        const failedUpdate = batchResults.find(({ error }) => error);
        if (failedUpdate?.error) throw failedUpdate.error;
      }

      if (insertRows.length) {
        const { data: approvedReviews, error: approvedReviewsError } = await supabaseAdmin
          .from("practice_topic_reviews")
          .select("student_user_id, topic_id")
          .in("student_user_id", insertRows.map(({ user_id }) => user_id))
          .eq("status", "approved");
        if (approvedReviewsError) throw approvedReviewsError;

        const approvedTopicsByStudent = new Map();
        for (const review of approvedReviews || []) {
          const studentId = String(review.student_user_id);
          const topics = approvedTopicsByStudent.get(studentId) || {};
          topics[review.topic_id] = { completed: true };
          approvedTopicsByStudent.set(studentId, topics);
        }

        const { error: insertError } = await supabaseAdmin
          .from("practise_progress")
          .insert(insertRows.map((row) => ({
            user_id: row.user_id,
            final_belt_levels: row.final_belt_levels,
            final_belt_levels_updated_at: row.final_belt_levels_updated_at,
            topic_progress: approvedTopicsByStudent.get(String(row.user_id)) || {},
          })));
        if (insertError) throw insertError;
      }
    }

    return res.status(200).json({ success: true, results });
  } catch (error) {
    console.error("Import student belt levels error:", error);
    return res.status(500).json({ error: "Could not import student belt levels." });
  }
});

router.get("/practice-progress", requireAuth, requireMentor, async (req, res) => {
  try {
    const db = req.authedSupabase;
    const { data: assignments, error: assignmentError } = await db
      .from("squad_students")
      .select("squad_id, student_user_id, assigned_at")
      .eq("mentor_user_id", req.user.id);

    if (assignmentError) {
      console.error("Fetch Practice Progress Assignments Error:", assignmentError);
      return res.status(400).json({ error: assignmentError.message });
    }

    if (!assignments?.length) {
      return res.status(200).json({ success: true, students: [] });
    }

    const studentIds = [...new Set(assignments.map(({ student_user_id }) => student_user_id))];
    const [
      { data: profiles, error: profileError },
      { data: progress, error: progressError },
    ] = await Promise.all([
      db
        .from("profiles")
        .select("user_id, name, kalvium_email, personal_email, avatar_url")
        .in("user_id", studentIds),
      loadPracticeProgressRows(
        db,
        studentIds,
        "user_id, belt_progress, topic_progress, problem_progress"
      ),
    ]);

    if (profileError) {
      console.error("Fetch Practice Progress Profiles Error:", profileError);
      return res.status(400).json({ error: profileError.message });
    }

    if (progressError) {
      console.error("Fetch Assigned Student Practice Progress Error:", progressError);
      return res.status(400).json({ error: progressError.message });
    }

    const profilesByUserId = new Map(
      (profiles || []).map((profile) => [String(profile.user_id), profile])
    );
    const progressByUserId = new Map();

    for (const row of progress || []) {
      progressByUserId.set(String(row.user_id), {
        belt_progress: row.belt_progress || {},
        topic_progress: row.topic_progress || {},
        problem_progress: row.problem_progress || {},
        final_belt_levels: row.final_belt_levels || {},
        final_belt_levels_updated_at: row.final_belt_levels_updated_at || null,
      });
    }

    const students = assignments.map((assignment) => {
      const studentUserId = String(assignment.student_user_id);
      const profile = profilesByUserId.get(studentUserId) || {};

      return {
        student_user_id: assignment.student_user_id,
        squad_id: assignment.squad_id,
        assigned_at: assignment.assigned_at,
        name: profile.name || profile.kalvium_email || profile.personal_email || "Student",
        email: profile.kalvium_email || profile.personal_email || "",
        avatar_url: profile.avatar_url || "",
        progress: progressByUserId.get(studentUserId) || {
          belt_progress: {},
          topic_progress: {},
          problem_progress: {},
          final_belt_levels: {},
          final_belt_levels_updated_at: null,
        },
      };
    });

    return res.status(200).json({ success: true, students });
  } catch (error) {
    console.error("Fetch Practice Progress Error:", error);
    return res.status(500).json({ error: "Could not load assigned student practice progress." });
  }
});

router.get("/student-stats/:studentUserId", requireAuth, requireMentor, async (req, res) => {
  try {
    const { studentUserId } = req.params;
    const db = req.authedSupabase;

    const [profileRes, statsRes] = await Promise.all([
      db.from("profiles").select("*").eq("user_id", studentUserId).single(),
      db
        .from("leetcode_leaderboard")
        .select("*")
        .eq("user_id", studentUserId)
        .maybeSingle(),
    ]);

    if (profileRes.error || !profileRes.data) {
      return res.status(404).json({ error: "Student profile not found" });
    }

    const mergedData = { ...profileRes.data, ...(statsRes.data || {}) };
    const normalized = normalizeStudentActivity(mergedData);

    return res.status(200).json({ success: true, student: normalized });
  } catch (error) {
    console.error("Fetch Student Stats Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/assign-student", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const { student_user_id, squad_id } = req.body;
    const db = req.authedSupabase;

    if (!student_user_id) {
      return res.status(400).json({ error: "student_user_id is required" });
    }

    const { data, error } = await db
      .from("squad_students")
      .insert([
        {
          mentor_user_id: mentorUserId,
          student_user_id: student_user_id,
          squad_id: squad_id ? Number(squad_id) : null,
        },
      ])
      .select();

    if (error) {
      console.error("Assign Student Error:", error);
      return res.status(400).json({ error: error.message });
    }

    return res
      .status(200)
      .json({ success: true, message: "Student assigned successfully", data });
  } catch (error) {
    console.error("Server Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/unassign-student", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const { student_user_id } = req.body;
    const db = req.authedSupabase;

    if (!student_user_id) {
      return res.status(400).json({ error: "student_user_id is required" });
    }

    const { error } = await db.from("squad_students").delete().match({
      mentor_user_id: mentorUserId,
      student_user_id: student_user_id,
    });

    if (error) {
      console.error("Unassign Student Error:", error);
      return res.status(400).json({ error: error.message });
    }

    return res
      .status(200)
      .json({ success: true, message: "Student unassigned successfully" });
  } catch (error) {
    console.error("Server Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ==========================================
// MENTOR REVIEW — NOT IMPLEMENTED (disabled).
// These stubs are registered BEFORE the legacy implementations below,
// so Express matches them first and the old logic is never reached.
// ==========================================
router.get("/leetcode-review/queue", requireAuth, requireMentor, async (req, res) => {
  return res.status(501).json({ error: "Mentor Review is not implemented" });
});

router.patch("/leetcode-review/:studentUserId/approve", requireAuth, requireMentor, async (req, res) => {
  return res.status(501).json({ error: "Mentor Review is not implemented" });
});

router.patch("/leetcode-review/:studentUserId/reject", requireAuth, requireMentor, async (req, res) => {
  return res.status(501).json({ error: "Mentor Review is not implemented" });
});

// ==========================================
// MENTOR REVIEW QUEUE (LEGACY — DISABLED, unreachable due to stubs above)
// ==========================================

router.get("/leetcode-review/queue", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const db = req.authedSupabase;

    const { data: assignments, error: assignmentError } = await db
      .from("squad_students")
      .select("student_user_id, squad_id, assigned_at")
      .eq("mentor_user_id", mentorUserId);

    if (assignmentError) {
      console.error("Review Queue Assignment Error:", assignmentError);

      return res.status(400).json({
        error: assignmentError.message,
      });
    }

    if (!assignments || assignments.length === 0) {
      return res.status(200).json({
        success: true,
        count: 0,
        reviews: [],
      });
    }

    const studentIds = assignments
      .map((item) => item.student_user_id)
      .filter(Boolean);

    const { data: pendingSubmissions, error: submissionError } = await db
      .from("leetcode_submissions")
      .select(
        `
                id,
                user_id,
                leetcode_username,
                submission_id,
                title_slug,
                difficulty,
                submitted_at,
                flag_reason,
                review_status,
                status
            `
      )
      .eq("review_status", "pending")
      .in("user_id", studentIds)
      .order("submitted_at", {
        ascending: true,
      });

    if (submissionError) {
      console.error("Pending Submission Error:", submissionError);

      return res.status(400).json({
        error: submissionError.message,
      });
    }

    if (!pendingSubmissions || pendingSubmissions.length === 0) {
      return res.status(200).json({
        success: true,
        count: 0,
        reviews: [],
      });
    }

    const { data: profiles, error: profileError } = await db
      .from("profiles")
      .select(
        `
                user_id,
                name,
                avatar_url,
                squad_id,
                leetcode
            `
      )
      .in("user_id", studentIds);

    if (profileError) {
      console.error("Review Queue Profile Error:", profileError);

      return res.status(400).json({
        error: profileError.message,
      });
    }

    const { data: leaderboardData, error: leaderboardError } = await db
      .from("leetcode_leaderboard")
      .select(
        `
    id,
    user_id,
    profile_id,
    leetcode_username,
    easy_solved,
    medium_solved,
    hard_solved,
    total_solved,
    score
`
      )
      .in("user_id", studentIds);

    if (leaderboardError) {
      console.error("Review Queue Leaderboard Error:", leaderboardError);

      return res.status(400).json({
        error: leaderboardError.message,
      });
    }

    const profileMap = new Map();

    (profiles || []).forEach((profile) => {
      profileMap.set(String(profile.user_id), profile);
    });

    const leaderboardMap = new Map();

    (leaderboardData || []).forEach((row) => {
      leaderboardMap.set(String(row.user_id), row);
    });

    const reviews = [];

    for (const studentId of studentIds) {
      const studentPendingSubmissions = pendingSubmissions.filter(
        (submission) => String(submission.user_id) === String(studentId)
      );

      if (studentPendingSubmissions.length === 0) {
        continue;
      }

      const profile = profileMap.get(String(studentId)) || {};
      const leaderboard = leaderboardMap.get(String(studentId)) || {};

      reviews.push({
        student_user_id: studentId,
        name: profile.name || "Unknown Student",
        avatar_url: profile.avatar_url || null,
        squad_id: profile.squad_id || null,
        leetcode_username:
          leaderboard.leetcode_username ||
          studentPendingSubmissions[0]?.leetcode_username ||
          profile.leetcode ||
          "unknown",
        easy_solved: leaderboard.easy_solved || 0,
        medium_solved: leaderboard.medium_solved || 0,
        hard_solved: leaderboard.hard_solved || 0,
        total_solved: leaderboard.total_solved || 0,
        score: leaderboard.score || 0,
        pending_review_count: studentPendingSubmissions.length,
        pending_submissions: studentPendingSubmissions,
      });
    }

    return res.status(200).json({
      success: true,
      count: reviews.length,
      reviews,
    });
  } catch (error) {
    console.error("Mentor Review Queue Error:", error);

    return res.status(500).json({
      error: "Internal server error",
    });
  }
});

// ==========================================
// APPROVE MENTOR REVIEW
// ==========================================

router.patch(
  "/leetcode-review/:studentUserId/approve",
  requireAuth, requireMentor,
  async (req, res) => {
    try {
      const { studentUserId } = req.params;
      const db = req.authedSupabase;

      const { data: pending, error: pendingError } = await db
        .from("leetcode_submissions")
        .select("id")
        .eq("user_id", studentUserId)
        .eq("review_status", "pending");

      if (pendingError) {
        return res.status(400).json({
          error: pendingError.message,
        });
      }

      if (!pending || pending.length === 0) {
        return res.status(404).json({
          error: "No pending review found for this student",
        });
      }

      const { data, error } = await db
        .from("leetcode_submissions")
        .update({
          review_status: "approved",
          status: "APPROVED",
          flag_reason: null,
        })
        .eq("user_id", studentUserId)
        .eq("review_status", "pending")
        .select();

      if (error) {
        console.error("Approve Review Error:", error);

        return res.status(400).json({
          error: error.message,
        });
      }

      const { data: stillPending } = await db
        .from("leetcode_submissions")
        .select("id")
        .eq("user_id", studentUserId)
        .eq("review_status", "pending")
        .limit(1);

      const hasPendingReviews = stillPending && stillPending.length > 0;

      await db
        .from("leetcode_leaderboard")
        .update({
          is_suspended: hasPendingReviews,
          suspension_reason: hasPendingReviews
            ? "Pending mentor review for suspicious submission patterns"
            : null,
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", studentUserId);

      console.log(
        `[APPROVAL] User ${studentUserId} | Suspension lifted - ready for leaderboard`
      );

      return res.status(200).json({
        success: true,
        message: "Review approved successfully",
        updated: data,
      });
    } catch (error) {
      console.error("Approve Review Server Error:", error);

      return res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// REJECT MENTOR REVIEW
// ==========================================

router.patch(
  "/leetcode-review/:studentUserId/reject",
  requireAuth, requireMentor,
  async (req, res) => {
    try {
      const { studentUserId } = req.params;
      const db = req.authedSupabase;

      const { data: pending, error: pendingError } = await db
        .from("leetcode_submissions")
        .select("id")
        .eq("user_id", studentUserId)
        .eq("review_status", "pending");

      if (pendingError) {
        return res.status(400).json({
          error: pendingError.message,
        });
      }

      if (!pending || pending.length === 0) {
        return res.status(404).json({
          error: "No pending review found for this student",
        });
      }

      const { data, error } = await db
        .from("leetcode_submissions")
        .update({
          review_status: "rejected",
          status: "REJECTED",
        })
        .eq("user_id", studentUserId)
        .eq("review_status", "pending")
        .select();

      if (error) {
        console.error("Reject Review Error:", error);

        return res.status(400).json({
          error: error.message,
        });
      }

      await db
        .from("leetcode_leaderboard")
        .update({
          is_suspended: true,
          suspension_reason:
            "Rejected for suspicious submission patterns - Academic integrity violation",
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", studentUserId);

      console.log(
        `[REJECTION] User ${studentUserId} | Permanently suspended for academic integrity violation`
      );

      return res.status(200).json({
        success: true,
        message:
          "Suspicious submissions rejected - Student suspended from leaderboard",
        updated: data,
      });
    } catch (error) {
      console.error("Reject Review Server Error:", error);

      return res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);

// ==========================================
// LEETCODE SESSION ROUTES
// ==========================================

// Session live-refresh limiter - one real-time snapshot per 45 seconds per mentor.
// requireAuth is mounted before this so req.user is always present, which lets us
// key on the mentor id. Note: referencing req.ip here would make express-rate-limit
// v8 throw ERR_ERL_KEY_GEN_IPV6 at import time, so the key is mentor-only.
const sessionRateLimiter = rateLimit({
  windowMs: 45 * 1000,
  max: 2,
  keyGenerator: (req) => String(req.user?.id || "anonymous"),
  message: { error: "Please wait 45 seconds before requesting another update" },
  standardHeaders: true,
  legacyHeaders: false,
});

// ==========================================
// REAL-TIME LEETCODE ACTIVITY HELPERS
// ==========================================
//
// The leetcode_leaderboard table is refreshed by the daily cron, so it can be
// up to 24h stale. During a live mentor session we query LeetCode directly and
// diff the snapshot against the baseline captured when the session started.

const LEETCODE_LIVE_GRAPHQL_URL = "https://leetcode.com/graphql";
const LIVE_STATS_CACHE_TTL_MS = 25 * 1000;
const LEETCODE_FETCH_TIMEOUT_MS = 8000;

// handle -> { data, fetchedAt }: stops LeetCode being hammered when several
// mentors poll inside the same 45 second window
const liveStatsCache = new Map();

// sessionId -> { startedAt, users: { [userId]: { totalSolved, submissionIds, solvedSlugs } } }
// Baseline captured at session start; only meaningful while the session lives,
// so it is kept in memory rather than in the database.
const sessionBaselines = new Map();

// Activity buckets a mentor sees for every student inside a live session.
//   completed     -> at least one NEW unique problem was accepted
//   attempted     -> accepted submission(s) arrived, but the student's unique
//                    solved count did not move, i.e. they re-submitted a
//                    problem they had already solved before the session
//   not_completed -> nothing accepted during the session
// These three buckets are mutually exclusive, so they always add up to total.
const ACTIVITY_STATUS = {
  COMPLETED: "completed",
  ATTEMPTED: "attempted",
  NOT_COMPLETED: "not_completed",
};

const ACTIVITY_STATUS_LABELS = {
  [ACTIVITY_STATUS.COMPLETED]: "Completed",
  [ACTIVITY_STATUS.ATTEMPTED]: "Attempted (already solved)",
  [ACTIVITY_STATUS.NOT_COMPLETED]: "Not completed",
};

// Surfaced to mentors whenever a student only re-submitted already solved
// problems, so they can verify a real improvement instead of trusting a click.
const ATTEMPTED_ACTIVITY_MESSAGE =
  "Re-submitted a question they had already solved - LeetCode unique solve count did not increase. Verify the improvement before awarding credit.";

// Single source of truth for "what did this student do during the session?"
const getStudentActivityStatus = (student) => {
  if (student?.activity_status) return student.activity_status;

  // Fallback for payloads created before activity_status existed
  return student?.completed_during_session
    ? ACTIVITY_STATUS.COMPLETED
    : ACTIVITY_STATUS.NOT_COMPLETED;
};

// Accepts either a bare handle or a full profile URL
const extractLeetcodeHandle = (value) => {
  if (!value) return null;

  const raw = String(value).trim();
  if (!raw) return null;

  if (raw.includes("leetcode.com")) {
    const parts = raw.split("/").filter(Boolean);
    const candidate = parts[parts.length - 1];
    if (!candidate || candidate === "u") return null;
    return candidate;
  }

  return raw;
};

const LIVE_STATS_QUERY_FULL = `
  query getLiveUserStats($username: String!) {
    matchedUser(username: $username) {
      username
      submitStatsGlobal {
        acSubmissionNum {
          difficulty
          count
        }
      }
    }
    recentAcSubmissionList(username: $username, limit: 20) {
      id
      title
      titleSlug
      timestamp
    }
  }
`;

const LIVE_STATS_QUERY_FAST = `
  query getLiveUserStatsFast($username: String!) {
    matchedUser(username: $username) {
      username
      submitStatsGlobal {
        acSubmissionNum {
          difficulty
          count
        }
      }
    }
  }
`;

// Pulls stats straight from LeetCode so a session sees live data instead of the
// once-a-day values stored in leetcode_leaderboard. Two shapes are supported:
// "full" (stats + recent submissions, used on manual refresh / updates) and
// "fast" (stats only, used when starting a session so it returns quickly).
async function fetchLiveLeetcodeStats(username, mode = "full", { forceFresh = false } = {}) {
  const handle = extractLeetcodeHandle(username);
  if (!handle) return null;

  const cached = liveStatsCache.get(handle);
  if (!forceFresh && cached && Date.now() - cached.fetchedAt < LIVE_STATS_CACHE_TTL_MS) {
    // A cached FULL snapshot satisfies both modes. A cached FAST snapshot is
    // only good enough for another fast request - never serve it as full or
    // the session would lose its recent-submissions baseline.
    if (mode === "fast" || cached.full) {
      return cached.data;
    }
  }

  if (typeof fetch !== "function") {
    console.warn("[LIVE LEETCODE] global fetch unavailable - Node 18+ required");
    return cached?.data || null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LEETCODE_FETCH_TIMEOUT_MS);

  try {
    const isFast = mode === "fast";

    const response = await fetch(LEETCODE_LIVE_GRAPHQL_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Referer: "https://leetcode.com",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({
        query: isFast ? LIVE_STATS_QUERY_FAST : LIVE_STATS_QUERY_FULL,
        variables: { username: handle },
      }),
    });

    if (!response.ok) {
      console.warn(`[LIVE LEETCODE] ${handle} responded with HTTP ${response.status}`);
      return cached?.data || null;
    }

    const result = await response.json();
    const matchedUser = result?.data?.matchedUser;

    if (!matchedUser) {
      console.warn(`[LIVE LEETCODE] ${handle} was not found`);
      return cached?.data || null;
    }

    const submitStats = matchedUser.submitStatsGlobal?.acSubmissionNum || [];

    // Fast mode fetches stats only; keep any previously-cached recent
    // submissions so the session baseline still has ids to diff against.
    const previousSubs = cached?.data?.recentSubmissions || [];

    const data = {
      username: matchedUser.username,
      totalSolved: submitStats.find((item) => item.difficulty === "All")?.count || 0,
      easySolved: submitStats.find((item) => item.difficulty === "Easy")?.count || 0,
      mediumSolved: submitStats.find((item) => item.difficulty === "Medium")?.count || 0,
      hardSolved: submitStats.find((item) => item.difficulty === "Hard")?.count || 0,
      recentSubmissions: isFast
        ? previousSubs
        : (result?.data?.recentAcSubmissionList || []).map((sub) => ({
          id: String(sub.id),
          title: sub.title,
          titleSlug: sub.titleSlug,
          timestamp: Number(sub.timestamp) || 0,
        })),
    };

    liveStatsCache.set(handle, { data, fetchedAt: Date.now(), full: !isFast });
    return data;
  } catch (err) {
    console.warn(`[LIVE LEETCODE] Failed for ${handle}:`, err?.message || err);
    return cached?.data || null;
  } finally {
    clearTimeout(timeout);
  }
}

// Students assigned to the given squads, with their LeetCode handle resolved
async function getSessionStudents(db, squadIds = []) {
  if (!Array.isArray(squadIds) || squadIds.length === 0) return [];

  const { data: squadStudents, error: squadError } = await db
    .from("squad_students")
    .select("student_user_id")
    .in("squad_id", squadIds);

  if (squadError) throw squadError;
  if (!squadStudents || squadStudents.length === 0) return [];

  const studentIds = [...new Set(squadStudents.map((row) => row.student_user_id))];

  const [profileRes, leaderboardRes] = await Promise.all([
    db.from("profiles").select("*").in("user_id", studentIds),
    db.from("leetcode_leaderboard").select("*").in("user_id", studentIds),
  ]);

  const leaderboardMap = {};
  (leaderboardRes.data || []).forEach((row) => {
    leaderboardMap[row.user_id] = row;
  });

  return (profileRes.data || []).map((profile) => {
    const leaderboard = leaderboardMap[profile.user_id] || null;

    return {
      user_id: profile.user_id,
      name: profile.name || "Unnamed Student",
      avatar_url: profile.avatar_url || null,
      kalvium_email: profile.kalvium_email || profile.kalviumEmail || null,
      squad_id: profile.squad_id || null,
      leetcode_username: extractLeetcodeHandle(
        profile.leetcode || profile.leetcode_url || leaderboard?.leetcode_username
      ),
      // profile_id is the leetcode_leaderboard conflict key; has_leaderboard_row
      // guards the session-end activity write so we never insert a partial row.
      profile_id: profile.id || null,
      has_leaderboard_row: Boolean(leaderboard),
      db_total_solved: Number(leaderboard?.total_solved) || 0,
      db_last_solved_at: leaderboard?.last_solved_at || null,
      is_suspended: Boolean(leaderboard?.is_suspended),
    };
  });
}

// Adds real-time LeetCode data to each student (parallel batches with a small
// concurrency limit, so starting a session does not take N sequential round
// trips to LeetCode)
const LIVE_STATS_CONCURRENCY = 8;

async function attachLiveStats(students = [], mode = "full", { forceFresh = false } = {}) {
  const enriched = new Array(students.length);

  const worker = async (queue) => {
    while (queue.length > 0) {
      const index = queue.pop();
      const student = students[index];

      if (!student.leetcode_username) {
        enriched[index] = {
          ...student,
          has_leetcode: false,
          live_total_solved: null,
          live_easy_solved: 0,
          live_medium_solved: 0,
          live_hard_solved: 0,
          recent_submissions: [],
          last_activity: student.db_last_solved_at,
          fetch_failed: false,
        };
        continue;
      }

      const live = await fetchLiveLeetcodeStats(student.leetcode_username, mode, { forceFresh });
      const latestSubmission = live?.recentSubmissions?.[0] || null;

      enriched[index] = {
        ...student,
        has_leetcode: true,
        live_total_solved: live ? live.totalSolved : null,
        live_easy_solved: live?.easySolved || 0,
        live_medium_solved: live?.mediumSolved || 0,
        live_hard_solved: live?.hardSolved || 0,
        recent_submissions: live?.recentSubmissions || [],
        last_activity: latestSubmission?.timestamp
          ? new Date(latestSubmission.timestamp * 1000).toISOString()
          : student.db_last_solved_at,
        fetch_failed: !live,
      };
    }
  };

  const queue = students.map((_, index) => index);
  const workerCount = Math.min(LIVE_STATS_CONCURRENCY, students.length);
  const workers = Array.from({ length: workerCount }, () => worker(queue));
  await Promise.all(workers);

  return enriched;
}

// Persist the fresh activity snapshot captured at session end back into
// leetcode_leaderboard, so the mentor's Assigned/Overview lists reflect it
// immediately. A student who solved in the morning but not during the session
// must still read as active afterwards.
//
// Activity-only: last_solved_at + is_leetcode_active (+ updated_at). Solved
// counts, score, ranking and suspension remain owned by the daily cron. Uses
// the service-role client because mentors have no write access to this table
// under RLS. Never throws - a failed write must not break ending a session.
async function persistSessionActivity(students = []) {
  if (!supabaseAdmin) {
    console.warn(
      "[SESSION ACTIVITY PERSIST] Skipped - SUPABASE_SERVICE_KEY not configured"
    );
    return;
  }

  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();

  const rows = students
    .filter(
      (student) =>
        student.has_leetcode &&
        !student.fetch_failed &&
        student.profile_id &&
        student.has_leaderboard_row &&
        student.last_activity
    )
    .map((student) => {
      const lastSolvedMs = new Date(student.last_activity).getTime();
      return {
        profile_id: student.profile_id,
        user_id: student.user_id,
        last_solved_at: student.last_activity,
        // Same 24h rule the daily cron uses, so the inactivity email stays
        // consistent with what the dashboard shows.
        is_leetcode_active:
          Number.isFinite(lastSolvedMs) && nowMs - lastSolvedMs <= ONE_DAY_MS,
        updated_at: new Date().toISOString(),
      };
    });

  if (rows.length === 0) return;

  try {
    const { error } = await supabaseAdmin
      .from("leetcode_leaderboard")
      .upsert(rows, { onConflict: "profile_id" });

    if (error) {
      console.warn("[SESSION ACTIVITY PERSIST] Failed:", error.message);
      return;
    }

    console.log(
      `[SESSION ACTIVITY PERSIST] Updated ${rows.length} student(s)`
    );
  } catch (err) {
    console.warn(
      "[SESSION ACTIVITY PERSIST] Exception:",
      err?.message || err
    );
  }
}

// GET /mentor/dashboard/leetcode-session
// Returns the mentor's active session together with a live LeetCode snapshot
router.get("/leetcode-session", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const db = req.authedSupabase;

    const { data: activeSession, error: sessionError } = await db
      .from("mentor_leetcode_sessions")
      .select("*")
      .eq("mentor_id", mentorUserId)
      .eq("status", "active")
      .maybeSingle();

    if (sessionError) {
      return res.status(400).json({ error: sessionError.message });
    }

    if (!activeSession) {
      return res.status(200).json({
        active: false,
        session: null,
        students: [],
        summary: null,
        lastUpdated: null
      });
    }

    return res.status(200).json(await buildSessionPayload(db, activeSession));
  } catch (err) {
    console.error("Session status error:", err);
    return res.status(500).json({ error: "Failed to get session status" });
  }
});

// POST /mentor/dashboard/leetcode-session/start
router.post("/leetcode-session/start", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const { squad_ids } = req.body;
    const db = req.authedSupabase;

    if (!squad_ids || !Array.isArray(squad_ids) || squad_ids.length === 0) {
      return res.status(400).json({ error: "Squad IDs are required" });
    }

    // A mentor may only monitor squads they actually own. Without this check a
    // crafted request could watch another mentor's squad.
    const { data: ownedSquads, error: ownedSquadsError } = await db
      .from("mentor_squads")
      .select("squad_id")
      .eq("mentor_user_id", mentorUserId);

    if (ownedSquadsError) {
      console.error("Session squad ownership lookup failed:", ownedSquadsError);
      return res.status(400).json({ error: ownedSquadsError.message });
    }

    const ownedSquadIds = new Set(
      (ownedSquads || []).map((row) => String(row.squad_id))
    );

    const requestedSquadIds = squad_ids.map((id) => String(id));

    const unownedSquadIds = requestedSquadIds.filter(
      (id) => !ownedSquadIds.has(id)
    );

    if (unownedSquadIds.length > 0) {
      return res.status(403).json({
        error: "You can only monitor squads assigned to you",
        unownedSquadIds,
      });
    }

    // Only one live session per mentor - close any leftover active session
    const { data: existingSession, error: existingError } = await db
      .from("mentor_leetcode_sessions")
      .select("id")
      .eq("mentor_id", mentorUserId)
      .eq("status", "active")
      .maybeSingle();

    if (existingError) {
      return res.status(400).json({ error: existingError.message });
    }

    if (existingSession) {
      sessionBaselines.delete(String(existingSession.id));

      await db
        .from("mentor_leetcode_sessions")
        .update({
          status: "ended",
          ended_at: new Date().toISOString(),
          last_activity: new Date().toISOString()
        })
        .eq("id", existingSession.id);
    }

    const { data: newSession, error: createError } = await db
      .from("mentor_leetcode_sessions")
      .insert([{
        mentor_id: mentorUserId,
        squad_ids: squad_ids,
        status: "active",
        started_at: new Date().toISOString(),
        last_activity: new Date().toISOString()
      }])
      .select()
      .single();

    if (createError) {
      console.error("Session creation error:", createError);
      return res.status(500).json({ error: createError.message });
    }

    // Capture the live LeetCode baseline straight away, so "completed during
    // session" is measured from this exact moment onwards. Bypass the shared
    // liveStatsCache: it may hold a snapshot from an earlier poll, and using
    // it as the baseline would mark old solves as "completed at second 0".
    // Fast mode (stats only, parallel) keeps session start snappy; recent
    // submissions are timestamp-guarded, so old solves stay out.
    let payload = { active: false, session: newSession, students: [], summary: null };

    try {
      const baseStudents = await getSessionStudents(db, squad_ids);
      // forceFresh: bypass the shared cache so the baseline is a truly fresh
      // snapshot — a cached snapshot from an earlier poll would mark old
      // solves as "completed at second 0".
      const initialStudents = await attachLiveStats(baseStudents, "fast", { forceFresh: true });

      setSessionBaseline(newSession, initialStudents, db);

      payload = await buildSessionPayload(db, newSession, "fast", { forceFresh: true });
    } catch (baselineError) {
      console.warn(
        "Session baseline capture failed:",
        baselineError?.message || baselineError
      );
    }

    return res.status(201).json({
      success: true,
      message: "Session started successfully",
      ...payload,
    });
  } catch (err) {
    console.error("Start session error:", err);
    return res.status(500).json({ error: "Failed to start session" });
  }
});

// POST /mentor/dashboard/leetcode-session/end
// Captures the final live snapshot BEFORE the baseline is dropped, so the
// mentor can review / re-download this session later (Review Report).
router.post("/leetcode-session/end", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;

    const db = req.authedSupabase;

    const { data: session, error: sessionError } = await db
      .from("mentor_leetcode_sessions")
      .select("*")
      .eq("mentor_id", mentorUserId)
      .eq("status", "active")
      .maybeSingle();

    if (sessionError) {
      return res.status(400).json({ error: sessionError.message });
    }

    if (!session) {
      return res.status(404).json({ error: "No active session found" });
    }

    let reportSnapshot = null;
    const endedAt = new Date().toISOString();
    let finalStudents = null;
    try {
      const baseStudents = await getSessionStudents(db, session.squad_ids || []);
      const liveStudents = await attachLiveStats(baseStudents, "full");
      finalStudents = withSessionActivity(liveStudents, session);
      reportSnapshot = buildSessionReportSnapshot(
        { ...session, ended_at: endedAt },
        finalStudents
      );
    } catch (snapshotError) {
      console.warn(
        "Final session snapshot capture failed:",
        snapshotError?.message || snapshotError
      );
    }

    // Refresh the stored activity for the students in this session so the
    // mentor's Assigned/Overview lists show up-to-date status right away, even
    // for students who solved before the session started.
    await persistSessionActivity(finalStudents || []);

    const updatePayload = {
      status: "ended",
      ended_at: endedAt,
      last_activity: endedAt,
    };
    // Older deployments may not have the column yet - only send it when a
    // snapshot was actually captured so the update never fails on legacy DBs.
    if (reportSnapshot) {
      updatePayload.report_snapshot = reportSnapshot;
    }

    const { error: updateError } = await db
      .from("mentor_leetcode_sessions")
      .update(updatePayload)
      .eq("id", session.id);

    if (updateError) {
      // report_snapshot column missing on older DBs: retry as metadata-only
      // rather than blocking the mentor from ending the session.
      if (reportSnapshot && /report_snapshot/i.test(updateError.message || "")) {
        console.warn(
          "report_snapshot column missing - ending session without snapshot. Run backend/migrations/add_leetcode_session_reports.sql"
        );
        const { error: retryError } = await db
          .from("mentor_leetcode_sessions")
          .update({
            status: "ended",
            ended_at: endedAt,
            last_activity: endedAt,
          })
          .eq("id", session.id);
        if (retryError) {
          console.error("Session end error:", retryError);
          return res.status(500).json({ error: retryError.message });
        }
      } else {
        console.error("Session end error:", updateError);
        return res.status(500).json({ error: updateError.message });
      }
    }

    // Drop the in-memory baseline - it is only valid for the live session
    sessionBaselines.delete(String(session.id));

    return res.status(200).json({
      success: true,
      message: "Session ended successfully",
      report: reportSnapshot
        ? {
          session_id: session.id,
          started_at: session.started_at,
          ended_at: endedAt,
          squad_ids: session.squad_ids || [],
          summary: reportSnapshot.summary,
        }
        : null,
    });
  } catch (err) {
    console.error("End session error:", err);
    return res.status(500).json({ error: "Failed to end session" });
  }
});

// Snapshot helpers for the Review Report (persisted student activity).
// The live session payload is trimmed before storing so the JSONB snapshot
// stays small but still supports review + Excel export later.
//
// Trims the live student payload down to what the Review Report needs, so the
// stored JSONB snapshot stays small but still supports view + Excel export.
function buildSessionReportSnapshot(session, students = []) {
  const summary = buildSessionSummary(students);

  return {
    version: 1,
    generated_at: new Date().toISOString(),
    session_id: session?.id ?? null,
    started_at: session?.started_at ?? null,
    ended_at: session?.ended_at ?? new Date().toISOString(),
    squad_ids: (session?.squad_ids || []).map((id) => String(id)),
    summary: {
      total: summary.total,
      completed: summary.completed,
      attempted: summary.attempted ?? 0,
      not_completed: summary.not_completed,
      completionRate: summary.completionRate,
    },
    students: students.map((student) => ({
      user_id: student.user_id,
      name: student.name || "Unnamed Student",
      avatar_url: student.avatar_url || null,
      kalvium_email: student.kalvium_email || null,
      squad_id: student.squad_id ?? null,
      leetcode_username: student.leetcode_username || null,
      has_leetcode: Boolean(student.has_leetcode),
      fetch_failed: Boolean(student.fetch_failed),
      activity_status: getStudentActivityStatus(student),
      activity_label:
        student.activity_label ||
        ACTIVITY_STATUS_LABELS[getStudentActivityStatus(student)],
      activity_message: student.activity_message || null,
      needs_verification: Boolean(student.needs_verification),
      completed_during_session: Boolean(student.completed_during_session),
      solved_during_session: student.solved_during_session ?? 0,
      new_submissions_count: student.new_submissions_count ?? 0,
      new_submissions: (student.new_submissions || []).map((sub) => ({
        id: String(sub.id),
        title: sub.title || "",
        titleSlug: sub.titleSlug || "",
        timestamp: Number(sub.timestamp) || 0,
      })),
      // Accepted submissions that did not increase the unique solve count:
      // the student re-submitted a question they had already solved.
      reattempt_count: student.reattempt_count ?? 0,
      reattempt_submissions: (student.reattempt_submissions || []).map((sub) => ({
        id: String(sub.id),
        title: sub.title || "",
        titleSlug: sub.titleSlug || "",
        timestamp: Number(sub.timestamp) || 0,
        was_already_solved: Boolean(sub.was_already_solved),
      })),
      live_total_solved:
        student.live_total_solved ?? student.db_total_solved ?? 0,
      last_activity: student.last_activity || null,
    })),
  };
}

// Shapes one ended-session row for the Review Report list. Legacy sessions
// (ended before snapshots existed) have report_snapshot = NULL, so they only
// expose timing/squad metadata and are flagged accordingly.
function toReviewReportRow(row) {
  const snapshot = row.report_snapshot || null;
  const summary = snapshot?.summary || null;
  const students = Array.isArray(snapshot?.students) ? snapshot.students : null;
  const startedAt = row.started_at || snapshot?.started_at || null;
  const endedAt = row.ended_at || snapshot?.ended_at || null;

  let durationMinutes = null;
  if (startedAt && endedAt) {
    const ms = new Date(endedAt).getTime() - new Date(startedAt).getTime();
    if (!Number.isNaN(ms) && ms >= 0) {
      durationMinutes = Math.round(ms / 60000);
    }
  }

  return {
    id: row.id,
    started_at: startedAt,
    ended_at: endedAt,
    squad_ids: (row.squad_ids || []).map((id) => String(id)),
    duration_minutes: durationMinutes,
    has_detailed_report: Boolean(snapshot && students),
    summary,
    // Full student array is returned so the mentor can expand / export
    // without a second round-trip.
    students,
  };
}

// Snapshot used as the reference point for "did this student solve something
// during the session?"
//
// The baseline is kept in memory for fast diffing AND mirrored to the session
// row (baseline JSONB) so it survives a server restart / redeploy. On refresh
// the backend reloads it from the DB instead of re-deriving it from current
// live data (which would reset every student's "solved during session" to 0).
function setSessionBaseline(session, students = [], db = null) {
  if (!session?.id) return;

  const users = {};
  let capturedCount = 0;
  students.forEach((student) => {
    // A baseline is only trustworthy when we actually reached LeetCode right
    // now. fetch_failed / null live_total_solved means "unknown", so the
    // student is recorded with baseline_ok: false and withSessionActivity
    // will refuse to mark them completed until a fresh fetch succeeds.
    const liveOk = !student.fetch_failed && student.live_total_solved != null;
    if (liveOk) capturedCount += 1;
    users[student.user_id] = {
      totalSolved: liveOk
        ? student.live_total_solved
        : (student.db_total_solved ?? 0),
      stale: !liveOk,
      submissionIds: (student.recent_submissions || []).map((sub) => sub.id),
      // Problems already accepted before the session started. Lets the diff
      // tell a genuine new solve apart from a "submit again" on an old solve.
      solvedSlugs: new Set(
        (student.recent_submissions || [])
          .map((sub) => sub.titleSlug)
          .filter(Boolean)
      ),
    };
  });

  const baseline = {
    startedAt: session.started_at,
    capturedCount,
    users,
  };
  sessionBaselines.set(String(session.id), baseline);

  // Mirror to the DB (fire-and-forget). solvedSlugs is a Set in memory, so it
  // is serialized to a plain array for JSONB. A failed write is non-fatal —
  // the in-memory baseline still works for the life of this process.
  if (db) {
    const serializable = {
      startedAt: baseline.startedAt,
      capturedCount: baseline.capturedCount,
      users: Object.fromEntries(
        Object.entries(baseline.users).map(([userId, u]) => [
          userId,
          {
            totalSolved: u.totalSolved,
            stale: u.stale,
            submissionIds: u.submissionIds,
            solvedSlugs: [...u.solvedSlugs],
          },
        ])
      ),
    };
    Promise.resolve(
      db
        .from("mentor_leetcode_sessions")
        .update({ baseline: serializable })
        .eq("id", session.id)
    )
      .then(({ error }) => {
        if (error && !/baseline/i.test(error.message || "")) {
          console.warn("[BASELINE PERSIST] Failed:", error.message);
        }
      })
      .catch(() => {});
  }
}

// Rebuilds an in-memory baseline (with solvedSlugs back as a Set) from the
// JSONB value stored on the session row. Returns null when there is nothing
// usable stored, so the caller can fall back to capturing a fresh baseline.
function loadBaselineFromDb(session) {
  const stored = session?.baseline;
  if (!stored || typeof stored !== "object" || !stored.users) return null;
  try {
    const users = Object.fromEntries(
      Object.entries(stored.users).map(([userId, u]) => [
        userId,
        {
          totalSolved: Number(u.totalSolved) || 0,
          stale: Boolean(u.stale),
          submissionIds: Array.isArray(u.submissionIds) ? u.submissionIds : [],
          solvedSlugs: new Set(Array.isArray(u.solvedSlugs) ? u.solvedSlugs : []),
        },
      ])
    );
    return {
      startedAt: stored.startedAt || session.started_at,
      capturedCount: Number(stored.capturedCount) || 0,
      users,
    };
  } catch {
    return null;
  }
}

// Compares the live snapshot against the baseline of the running session.
// A student can only be "completed" when BOTH sides are fresh: a verified
// baseline (captured from a successful fetch at session start) and a fresh
// live fetch now. Anything "unknown" stays not-completed rather than
// guessing — this is what stops the "5 finished at second 0" phantom.
//
// Re-submitting an already solved problem is NOT a completion: LeetCode gives
// that submission a brand new id, so it shows up as "new", but the student's
// unique solved counter never moves. Those submissions are reported as
// "attempted" (with a warning for the mentor) instead of "completed".
function withSessionActivity(students = [], session) {
  const baseline = sessionBaselines.get(String(session?.id)) || null;
  const startedAtMs = session?.started_at ? new Date(session.started_at).getTime() : 0;

  return students.map((student) => {
    const base = baseline?.users?.[student.user_id] || null;
    // No baseline entry at all (e.g. restarted server + brand-new code path
    // that hasn't captured yet): fall back to "not completed" instead of
    // comparing against the possibly-different live total.
    const baselineOk = Boolean(base) && !base.stale;
    const liveOk = !student.fetch_failed && student.live_total_solved != null;
    const comparable = baselineOk && liveOk;

    const baseTotalSolved = base?.totalSolved ?? 0;

    const knownIds = new Set(base?.submissionIds || []);

    // Problems the student was already credited for before the session began
    const knownSlugs =
      base?.solvedSlugs instanceof Set ? base.solvedSlugs : new Set();

    // Only trust new-submission ids when the baseline actually contained a
    // submission list (full fetch). Fast-mode baselines have [] ids, and
    // comparing a full list against [] would flag EVERYTHING as new — the
    // startedAtMs timestamp guard below is what keeps that case honest.
    const newSubmissions = comparable
      ? (student.recent_submissions || []).filter(
        (sub) => !knownIds.has(sub.id) && sub.timestamp * 1000 >= startedAtMs
      )
      : [];

    const solvedDuringSession = comparable
      ? Math.max(student.live_total_solved - baseTotalSolved, 0)
      : 0;

    // The unique-solve delta is the authority: it only grows when a problem the
    // student had never solved before is accepted. Any extra accepted
    // submission beyond that delta is a re-attempt of an already solved
    // problem, so it must never be reported as "Completed".
    const sortedNewSubmissions = [...newSubmissions].sort(
      (a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)
    );

    let reattemptBudget = Math.max(
      sortedNewSubmissions.length - solvedDuringSession,
      0
    );

    const reattemptSubmissions = [];
    const solveSubmissions = [];

    sortedNewSubmissions.forEach((submission) => {
      const alreadySolvedBeforeSession =
        Boolean(submission.titleSlug) && knownSlugs.has(submission.titleSlug);

      if (alreadySolvedBeforeSession || reattemptBudget > 0) {
        reattemptSubmissions.push({ ...submission, was_already_solved: alreadySolvedBeforeSession });
        if (reattemptBudget > 0) reattemptBudget -= 1;
        return;
      }

      solveSubmissions.push(submission);
    });

    const completed = solvedDuringSession > 0 || solveSubmissions.length > 0;
    const attemptedOnly = !completed && newSubmissions.length > 0;

    const activityStatus = completed
      ? ACTIVITY_STATUS.COMPLETED
      : attemptedOnly
        ? ACTIVITY_STATUS.ATTEMPTED
        : ACTIVITY_STATUS.NOT_COMPLETED;

    return {
      ...student,
      baseline_available: Boolean(base) && baselineOk,
      base_total_solved: baseTotalSolved,
      solved_during_session: solvedDuringSession,
      new_submissions: newSubmissions,
      new_submissions_count: newSubmissions.length,
      // Problems genuinely solved for the first time during the session
      solve_submissions: solveSubmissions,
      solve_submissions_count: solveSubmissions.length,
      // Accepted submissions that did not move the unique solve counter
      reattempt_submissions: reattemptSubmissions,
      reattempt_count: reattemptSubmissions.length,
      reattempt_during_session: reattemptSubmissions.length > 0,
      activity_status: activityStatus,
      activity_label: ACTIVITY_STATUS_LABELS[activityStatus],
      activity_message: attemptedOnly ? ATTEMPTED_ACTIVITY_MESSAGE : null,
      needs_verification: attemptedOnly,
      completed_during_session: completed,
      completed_today: completed,
      // Kept as an alias so existing UI code keeps working
      solved_today: solvedDuringSession,
    };
  });
}

// Payload a mentor sees while a session is active.
// "Attempted" students are kept out of Completed (nothing new was solved) and
// are surfaced separately so mentors can verify a re-submit of an old problem.
function buildSessionSummary(students = []) {
  const completed = students.filter(
    (student) => getStudentActivityStatus(student) === ACTIVITY_STATUS.COMPLETED
  );
  const attempted = students.filter(
    (student) => getStudentActivityStatus(student) === ACTIVITY_STATUS.ATTEMPTED
  );
  const pending = students.filter(
    (student) => getStudentActivityStatus(student) === ACTIVITY_STATUS.NOT_COMPLETED
  );

  const toSummaryEntry = (student) => ({
    user_id: student.user_id,
    name: student.name,
    avatar_url: student.avatar_url || null,
    kalvium_email: student.kalvium_email || null,
    squad_id: student.squad_id,
    leetcode_username: student.leetcode_username,
    has_leetcode: student.has_leetcode,
    activity_status: getStudentActivityStatus(student),
    activity_label:
      student.activity_label ||
      ACTIVITY_STATUS_LABELS[getStudentActivityStatus(student)],
    activity_message: student.activity_message || null,
    needs_verification: Boolean(student.needs_verification),
    total_solved: student.live_total_solved ?? student.db_total_solved ?? 0,
    base_total_solved: student.base_total_solved,
    solved_during_session: student.solved_during_session,
    new_submissions_count: student.new_submissions_count,
    new_submissions: student.new_submissions,
    // Problems accepted during the session that did NOT increase the unique
    // solve count, i.e. the student submitted an already solved question again.
    reattempt_count: student.reattempt_count ?? 0,
    reattempt_submissions: student.reattempt_submissions || [],
    solve_submissions: student.solve_submissions || [],
    last_activity: student.last_activity,
    fetch_failed: student.fetch_failed,
  });

  return {
    total: students.length,
    completed: completed.length,
    attempted: attempted.length,
    not_completed: pending.length,
    completionRate: students.length
      ? Math.round((completed.length / students.length) * 100)
      : 0,
    completedStudents: completed.map(toSummaryEntry),
    attemptedStudents: attempted.map(toSummaryEntry),
    notCompletedStudents: pending.map(toSummaryEntry),
    // Aliases kept so the existing panel UI keeps working
    completedToday: completed.length,
    attemptedToday: attempted.length,
    notCompletedToday: pending.length,
  };
}

// GET /mentor/dashboard/leetcode-session/reports?scope=last5|last3days
// Mentor-scoped history for the Review Report button. Defaults to the last 5
// ended sessions; scope=last3days uses a rolling 72h window on ended_at.
router.get("/leetcode-session/reports", requireAuth, requireMentor, async (req, res) => {
  try {
    const mentorUserId = req.user.id;
    const db = req.authedSupabase;
    const scope = String(req.query.scope || "last5").toLowerCase();
    const useLast3Days = scope === "last3days";

    const fetchReports = async (withSnapshot) => {
      let query = db
        .from("mentor_leetcode_sessions")
        .select(
          withSnapshot
            ? "id, mentor_id, squad_ids, status, started_at, ended_at, report_snapshot"
            : "id, mentor_id, squad_ids, status, started_at, ended_at"
        )
        .eq("mentor_id", mentorUserId)
        .eq("status", "ended")
        .order("ended_at", { ascending: false, nullsFirst: false })
        .order("id", { ascending: false })
        .limit(useLast3Days ? 50 : 5);

      if (useLast3Days) {
        const cutoff = new Date(
          Date.now() - 3 * 24 * 60 * 60 * 1000
        ).toISOString();
        query = query.gte("ended_at", cutoff);
      }

      return query;
    };

    let { data, error } = await fetchReports(true);

    if (error && /report_snapshot/i.test(error.message || "")) {
      console.warn(
        "report_snapshot column missing - returning metadata-only reports. Run backend/migrations/add_leetcode_session_reports.sql"
      );
      ({ data, error } = await fetchReports(false));
    }

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    let reports = (data || []).map(toReviewReportRow);

    if (useLast3Days) {
      const cutoffMs = Date.now() - 3 * 24 * 60 * 60 * 1000;
      reports = reports.filter((row) => {
        const endedMs = row.ended_at ? new Date(row.ended_at).getTime() : NaN;
        return !Number.isNaN(endedMs) && endedMs >= cutoffMs;
      });
    }

    return res.status(200).json({ scope, reports });
  } catch (err) {
    console.error("Session reports error:", err);
    return res.status(500).json({ error: "Failed to load session reports" });
  }
});

// Shared builder for GET /leetcode-session and GET /leetcode-session/update.
// mode is "fast" on session start (stats only, returns quickly) and "full" on
// refresh/update (stats + recent submissions for the activity diff).
async function buildSessionPayload(db, session, mode = "full", { forceFresh = false } = {}) {
  const baseStudents = await getSessionStudents(db, session.squad_ids || []);

  // A fresh session - or one restored after a server restart - has no baseline
  // in memory yet. Prefer the baseline persisted on the session row so a
  // restart does NOT reset every student's "solved during session" to 0; only
  // capture a brand-new one when nothing usable was stored.
  if (!sessionBaselines.has(String(session.id))) {
    const restored = loadBaselineFromDb(session);
    if (restored) {
      sessionBaselines.set(String(session.id), restored);
    } else {
      const initialStudents = await attachLiveStats(baseStudents, mode, { forceFresh });
      setSessionBaseline(session, initialStudents, db);
    }

    // IMPORTANT: diff the payload against the JUST-captured/restored baseline,
    // not against live data alone — solved_during_session must be ~0 at start.
    // When the baseline had to come from fast mode (no submission ids), the
    // timestamp guard in withSessionActivity keeps old solves out.
    const students = withSessionActivity(
      await attachLiveStats(baseStudents, mode, { forceFresh }),
      session
    );

    return {
      active: true,
      session,
      students,
      summary: buildSessionSummary(students),
      activityTimeline: Array.isArray(session.activity_timeline)
        ? session.activity_timeline
        : [],
      lastUpdated: new Date().toISOString(),
    };
  }

  const students = withSessionActivity(
    await attachLiveStats(baseStudents, mode, { forceFresh }),
    session
  );

  return {
    active: true,
    session,
    students,
    summary: buildSessionSummary(students),
    activityTimeline: Array.isArray(session.activity_timeline)
      ? session.activity_timeline
      : [],
    lastUpdated: new Date().toISOString(),
  };
}

// Appends one {time, completed, attempted, notCompleted} point to the session's
// activity_timeline and persists it (fire-and-forget), so the Activity-Over-Time
// chart is backend-authoritative and survives a refresh / device change instead
// of living only in the browser's localStorage. Keeps at most TIMELINE_MAX
// points (newest last). Returns the full timeline for the response payload.
const TIMELINE_MAX = 30;

async function appendTimelinePoint(db, session, summary) {
  const point = {
    time: new Date().toISOString(),
    completed: summary?.completedToday ?? summary?.completed ?? 0,
    attempted: summary?.attemptedToday ?? summary?.attempted ?? 0,
    notCompleted: summary?.notCompletedToday ?? summary?.not_completed ?? 0,
  };
  const existing = Array.isArray(session.activity_timeline)
    ? session.activity_timeline
    : [];
  const timeline = [...existing, point].slice(-TIMELINE_MAX);

  try {
    const { error } = await db
      .from("mentor_leetcode_sessions")
      .update({ activity_timeline: timeline })
      .eq("id", session.id);
    if (error && !/activity_timeline/i.test(error.message || "")) {
      console.warn("[TIMELINE PERSIST] Failed:", error.message);
    }
  } catch (err) {
    console.warn("[TIMELINE PERSIST] Exception:", err?.message || err);
  }

  return timeline;
}

// GET /mentor/dashboard/leetcode-session/update - Rate limited to 45s
// requireAuth runs first so the limiter can key on the mentor's own id
router.get("/leetcode-session/update", requireAuth, requireMentor, sessionRateLimiter, async (req, res) => {
  try {
    const mentorUserId = req.user.id;

    const db = req.authedSupabase;

    const { data: session, error: sessionError } = await db
      .from("mentor_leetcode_sessions")
      .select("*")
      .eq("mentor_id", mentorUserId)
      .eq("status", "active")
      .maybeSingle();

    if (sessionError) {
      return res.status(400).json({ error: sessionError.message });
    }

    if (!session) {
      return res.status(200).json({
        active: false,
        session: null,
        students: [],
        summary: null,
        lastUpdated: null
      });
    }

    // Heartbeat so stale sessions can be spotted
    await db
      .from("mentor_leetcode_sessions")
      .update({ last_activity: new Date().toISOString() })
      .eq("id", session.id);

    // Live LeetCode snapshot diffed against the baseline captured at start
    const payload = await buildSessionPayload(db, session);

    // Persist the fresh activity snapshot back into leetcode_leaderboard on
    // every auto-refresh (not just at session end). This keeps the mentor's
    // Assigned/Overview tabs live during the session and survives an abrupt
    // tab close, since the backend — not the browser — now holds the truth.
    // Fire-and-forget: a failed write must never break the refresh response.
    persistSessionActivity(payload.students || []).catch(() => {});

    // Append a timeline point (persisted to the DB) so the Activity-Over-Time
    // chart is backend-authoritative and restored from the backend on refresh.
    payload.activityTimeline = await appendTimelinePoint(
      db,
      session,
      payload.summary
    );

    return res.status(200).json(payload);
  } catch (err) {
    console.error("Session update error:", err);
    return res.status(500).json({ error: "Failed to update session" });
  }
});

// ==========================================
// LEETCODE EXCEPTION REQUESTS (student -> mentor approval)
// Fast: count endpoint is head-only so the Assigned badge loads instantly.
// ==========================================

// Resolve every student a mentor oversees. Students can be linked to a mentor
// two ways: (1) an explicit per-student roster row in squad_students, and
// (2) by squad — the mentor claims the squad in mentor_squads and the student's
// profile carries that squad_id. Both are authoritative, so a request from a
// squad-only student still surfaces on the mentor's dashboard.
async function getMentorStudentIds(mentorUserId) {
  const ids = new Set();
  try {
    const { data: assignments } = await supabaseAdmin
      .from("squad_students")
      .select("student_user_id")
      .eq("mentor_user_id", mentorUserId);
    (assignments || []).forEach((a) => a.student_user_id && ids.add(a.student_user_id));
  } catch { /* best effort */ }
  try {
    const { data: mentorSquads } = await supabaseAdmin
      .from("mentor_squads")
      .select("squad_id")
      .eq("mentor_user_id", mentorUserId);
    const squadIds = (mentorSquads || []).map((s) => String(s.squad_id)).filter(Boolean);
    if (squadIds.length > 0) {
      const { data: profiles } = await supabaseAdmin
        .from("profiles")
        .select("user_id")
        .in("squad_id", squadIds);
      (profiles || []).forEach((p) => p.user_id && ids.add(p.user_id));
    }
  } catch { /* best effort */ }
  return [...ids];
}

// GET /mentor/dashboard/exception-requests/count — pending count only
// GET /mentor/dashboard/student-monthly-activity/:studentUserId?month=YYYY-MM
// Monthly consistency graph source. DB reads only (snapshots + approved
// exception overlay) — zero LeetCode calls.
router.get("/student-monthly-activity/:studentUserId", requireAuth, requireMentor, async (req, res) => {
  try {
    const { studentUserId } = req.params;
    if (!studentUserId) return res.status(400).json({ error: "studentUserId required" });
    const monthParam = String(req.query?.month || "").slice(0, 7);
    const nowDate = new Date();
    const fallbackMonth = `${nowDate.getUTCFullYear()}-${String(nowDate.getUTCMonth() + 1).padStart(2, "0")}`;
    const monthStr = /^\d{4}-\d{2}$/.test(monthParam) ? monthParam : fallbackMonth;
    const yr = Number(monthStr.slice(0, 4));
    const mo = Number(monthStr.slice(5, 7));
    if (!yr || mo < 1 || mo > 12) return res.status(400).json({ error: "month must be YYYY-MM" });
    const assignedIds = await getMentorStudentIds(req.user.id);
    if (!assignedIds.includes(String(studentUserId))) {
      return res.status(403).json({ error: "Forbidden: student not assigned to you" });
    }
    const daysInMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
    const monthStart = `${monthStr}-01`;
    const monthEnd = `${monthStr}-${String(daysInMonth).padStart(2, "0")}`;
    const istTodayStr = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    let snapshotByDate = {};
    try {
      const { data: rows, error: snapErr } = await supabaseAdmin
        .from("leetcode_daily_snapshots")
        .select("date, total_solved, solved_count, did_solve, had_exception")
        .eq("user_id", String(studentUserId))
        .gte("date", monthStart)
        .lte("date", monthEnd);
      if (snapErr) throw snapErr;
      for (const r of rows || []) { if (r?.date) snapshotByDate[r.date] = r; }
    } catch (snapErr) {
      if (!String(snapErr.message || "").includes("leetcode_daily_snapshots")) throw snapErr;
      snapshotByDate = {};
    }
    let windows = [];
    try {
      const { data: exRows, error: exErr } = await supabaseAdmin
        .from("leetcode_exception_requests")
        .select("requested_days, reviewed_at, updated_at, created_at")
        .eq("student_user_id", String(studentUserId))
        .eq("status", "approved");
      if (exErr) throw exErr;
      windows = (exRows || []).map((row) => {
        const start = String(row.reviewed_at || row.updated_at || row.created_at || "").slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return null;
        const n = Number(row.requested_days) || 30;
        const [wy, wm, wd] = start.split("-").map(Number);
        const end = new Date(Date.UTC(wy, wm - 1, wd) + (n - 1) * 86400000).toISOString().slice(0, 10);
        return { start, end };
      }).filter(Boolean);
    } catch { windows = []; }

    // --- LeetCode monitor-session coverage for this student's squads ---
    // A day with an active monitor session counts as tracked even when
    // the student solved nothing that day.
    let studentSquadIds = [];
    try {
      const { data: ssRows, error: ssErr } = await supabaseAdmin
        .from("squad_students")
        .select("squad_id")
        .eq("student_user_id", String(studentUserId));
      if (ssErr) throw ssErr;
      studentSquadIds = [
        ...new Set(
          (ssRows || [])
            .map((r) => String(r.squad_id))
            .filter(Boolean)
        ),
      ];
    } catch { studentSquadIds = []; }

    const sessionDates = new Set();
    if (studentSquadIds.length > 0) {
      try {
        const { data: sessions, error: sesErr } = await supabaseAdmin
          .from("mentor_leetcode_sessions")
          .select("started_at, ended_at, squad_ids");
        if (sesErr) throw sesErr;
        for (const s of sessions || []) {
          const started = String(s.started_at || "").slice(0, 10);
          const ended = String(s.ended_at || "").slice(0, 10) || null;
          if (!started) continue;
          const squadIds = Array.isArray(s.squad_ids)
            ? s.squad_ids.map(String)
            : [];
          const hasOverlap = studentSquadIds.some((id) => squadIds.includes(id));
          if (!hasOverlap) continue;
          let cursor = new Date(Date.UTC(...started.split("-").map(Number)));
          const endDate = ended
            ? new Date(Date.UTC(...ended.split("-").map(Number)))
            : new Date();
          while (cursor <= endDate) {
            const ds = cursor.toISOString().slice(0, 10);
            if (ds >= monthStart && ds <= monthEnd) sessionDates.add(ds);
            cursor = new Date(
              Date.UTC(
                cursor.getUTCFullYear(),
                cursor.getUTCMonth(),
                cursor.getUTCDate() + 1
              )
            );
          }
        }
      } catch { sessionDates.clear(); }
    }

    const days = [];
    let completedDays = 0;
    let missedDays = 0;
    let sessionDays = 0;
    let exceptionDays = 0;
    let totalSolvedThisMonth = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${monthStr}-${String(d).padStart(2, "0")}`;
      const snap = snapshotByDate[dateStr];
      const solved = Number(snap?.solved_count) || 0;
      const exc = Boolean(snap?.had_exception) || windows.some((w) => w.start <= dateStr && dateStr <= w.end);
      const onSession = sessionDates.has(dateStr);
      let status;
      if (dateStr > istTodayStr) { status = "future"; }
      else if (exc) { status = "exception"; exceptionDays++; }
      else if (solved > 0 || snap?.did_solve) { status = "completed"; completedDays++; }
      else if (onSession) { status = "session"; sessionDays++; }
      else { status = "missed"; missedDays++; }
      totalSolvedThisMonth += solved;
      days.push({
        date: dateStr, day: d, solved_count: solved,
        total_solved: snap ? Number(snap.total_solved) || 0 : null,
        has_snapshot: Boolean(snap), had_exception: exc, had_session: onSession, status,
      });
    }
    return res.status(200).json({
      student_user_id: String(studentUserId), month: monthStr,
      summary: { completedDays, missedDays, sessionDays, exceptionDays, totalSolvedThisMonth, daysTracked: Object.keys(snapshotByDate).length },
      days,
    });
  } catch (err) {
    console.error("[MONTHLY ACTIVITY] Failed:", err.message);
    return res.status(500).json({ error: "Failed to load monthly activity" });
  }
});

router.get("/exception-requests/count", requireAuth, requireMentor, async (req, res) => {
  try {
    if (!supabaseAdmin) return res.status(200).json({ pendingCount: 0 });
    const mentorUserId = req.user.id;
    const assignedIds = await getMentorStudentIds(mentorUserId);
    let query = supabaseAdmin
      .from("leetcode_exception_requests")
      .select("id", { count: "exact", head: true })
      .eq("status", "pending");
    if (assignedIds.length > 0) {
      query = query.or(`mentor_user_id.eq.${mentorUserId},and(mentor_user_id.is.null,student_user_id.in.(${assignedIds.join(",")}))`);
    } else {
      query = query.eq("mentor_user_id", mentorUserId);
    }
    const { count, error } = await query;
    if (error) throw error;
    return res.status(200).json({ pendingCount: count || 0 });
  } catch (err) {
    if (String(err?.message || "").includes("leetcode_exception_requests")) {
      return res.status(200).json({ pendingCount: 0 });
    }
    return res.status(500).json({ error: "Failed to load exception count" });
  }
});

// GET /mentor/dashboard/exception-requests — pending + recent history
router.get("/exception-requests", requireAuth, requireMentor, async (req, res) => {
  try {
    if (!supabaseAdmin) return res.status(200).json({ success: true, requests: [] });
    const mentorUserId = req.user.id;
    const assignedIds = await getMentorStudentIds(mentorUserId);
    let query = supabaseAdmin
      .from("leetcode_exception_requests")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (assignedIds.length > 0) {
      query = query.or(`mentor_user_id.eq.${mentorUserId},student_user_id.in.(${assignedIds.join(",")})`);
    } else {
      query = query.eq("mentor_user_id", mentorUserId);
    }
    const { data: requests, error } = await query;
    if (error) throw error;
    const studentIds = [...new Set((requests || []).map((r) => r.student_user_id).filter(Boolean))];
    const profileMap = {};
    if (studentIds.length > 0) {
      const { data: profiles } = await supabaseAdmin
        .from("profiles")
        .select("user_id,name,avatar_url,kalvium_email,squad_id,leetcode")
        .in("user_id", studentIds);
      (profiles || []).forEach((p) => { profileMap[p.user_id] = p; });
    }
    const enriched = (requests || []).map((r) => ({
      ...r,
      student_name: profileMap[r.student_user_id]?.name || "Student",
      student_avatar: profileMap[r.student_user_id]?.avatar_url || null,
      student_email: profileMap[r.student_user_id]?.kalvium_email || null,
      student_squad: profileMap[r.student_user_id]?.squad_id || r.squad_id || null,
      student_leetcode: profileMap[r.student_user_id]?.leetcode || null,
    }));
    return res.status(200).json({ success: true, requests: enriched, pendingCount: enriched.filter((r) => r.status === "pending").length });
  } catch (err) {
    if (String(err?.message || "").includes("leetcode_exception_requests")) {
      return res.status(200).json({ success: true, requests: [], pendingCount: 0 });
    }
    return res.status(500).json({ error: "Failed to load exception requests" });
  }
});

// PATCH approve / reject a single exception request
async function decideExceptionRequest(req, res, decision) {
  try {
    if (!supabaseAdmin) return res.status(500).json({ error: "Unavailable" });
    const mentorUserId = req.user.id;
    const requestId = req.params.id;
    const mentorNote = String(req.body?.mentor_note || req.body?.note || "").trim().slice(0, 1000) || null;
    const { data: existing, error: fetchError } = await supabaseAdmin
      .from("leetcode_exception_requests")
      .select("*")
      .eq("id", requestId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ error: "Request not found" });
    // A mentor may act on a pending request (approve / reject) and may also
    // DECLINE (revoke) a previously-approved exception at any time. Re-approving
    // an already-decided request, or re-rejecting a rejected one, is a no-op.
    if (decision === "approved" && existing.status !== "pending") {
      return res.status(409).json({ error: "Already " + existing.status });
    }
    if (decision === "rejected" && existing.status === "rejected") {
      return res.status(409).json({ error: "Already rejected" });
    }
    // Revoking = declining a request that was already approved.
    const isRevoke = decision === "rejected" && existing.status === "approved";
    // A mentor may decide a request if they are the stored primary mentor, an
    // explicit per-student roster mentor (squad_students), OR any mentor who
    // owns the student's squad (mentor_squads) — a squad can have several
    // mentors, and all of them see the request on their dashboard, so all of
    // them must be able to act on it.
    let allowed = existing.mentor_user_id === mentorUserId;
    if (!allowed) {
      const { data: assignment } = await supabaseAdmin
        .from("squad_students")
        .select("mentor_user_id")
        .eq("mentor_user_id", mentorUserId)
        .eq("student_user_id", existing.student_user_id)
        .maybeSingle();
      allowed = !!assignment;
    }
    if (!allowed && existing.squad_id != null && String(existing.squad_id).trim() !== "") {
      const { data: squadMentor } = await supabaseAdmin
        .from("mentor_squads")
        .select("mentor_user_id")
        .eq("mentor_user_id", mentorUserId)
        .eq("squad_id", existing.squad_id)
        .maybeSingle();
      allowed = !!squadMentor;
    }
    if (!allowed) return res.status(403).json({ error: "Forbidden: not your assigned student" });
    const now = new Date().toISOString();
    const { data: updated, error: updateError } = await supabaseAdmin
      .from("leetcode_exception_requests")
      .update({ status: decision, mentor_note: mentorNote, reviewed_by: mentorUserId, reviewed_at: now, updated_at: now })
      .eq("id", requestId)
      .select()
      .single();
    if (updateError) throw updateError;
    notifyStudentOfExceptionDecision({ studentUserId: existing.student_user_id, decision, mentorNote, days: existing.requested_days, revoked: isRevoke }).catch(() => {});
    return res.status(200).json({ success: true, request: updated });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update request" });
  }
}

router.patch("/exception-requests/:id/approve", requireAuth, requireMentor, (req, res) => decideExceptionRequest(req, res, "approved"));
router.patch("/exception-requests/:id/reject", requireAuth, requireMentor, (req, res) => decideExceptionRequest(req, res, "rejected"));

async function notifyStudentOfExceptionDecision({ studentUserId, decision, mentorNote, days, revoked = false }) {
  try {
    if (!process.env.BREVO_API_KEY) return;
    let studentEmail = null;
    let studentName = "Student";
    try {
      const { data: sProfile } = await supabaseAdmin
        .from("profiles")
        .select("name,kalvium_email,personal_email")
        .eq("user_id", studentUserId)
        .maybeSingle();
      studentEmail = sProfile?.kalvium_email || sProfile?.personal_email || null;
      studentName = sProfile?.name || studentName;
    } catch { /* best effort */ }
    const recipient = (process.env.TEST_EMAIL || "").trim() || studentEmail;
    if (!recipient) return;
    const accepted = decision === "approved";
    const safe = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // Three distinct outcomes: accepted, declined-after-approval (revoked),
    // and a plain rejection of a pending request.
    const subject = accepted
      ? "Your LeetCode Exception Was Accepted"
      : revoked
        ? "Your LeetCode Exception Was Declined"
        : "Update on Your LeetCode Exception Request";
    const bodyLine = accepted
      ? `Your mentor has <strong>accepted</strong> your LeetCode exception request. Your dashboard now shows a <strong>Request accepted</strong> tag on your LeetCode Status for <strong>${Number(days) || 30} day${Number(days) === 1 ? "" : "s"}</strong>.`
      : revoked
        ? `Your mentor has <strong>declined</strong> the LeetCode exception that was previously accepted. Your exception is no longer active, so please resume solving on <a href="https://leetcode.com/problemset/">LeetCode</a> to stay on track.`
        : `Your mentor has <strong>declined</strong> your LeetCode exception request.`;
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "api-key": process.env.BREVO_API_KEY },
      body: JSON.stringify({
        sender: { name: "Kalvium Portfolio Management", email: "kpm-squad@googlegroups.com" },
        to: [{ email: recipient, name: studentName }],
        subject,
        htmlContent: `<div style="font-family: Arial, Helvetica, sans-serif; color:#333; font-size:14px; line-height:1.6;"><p>Hi ${safe(studentName)},</p><p>${bodyLine}</p>${mentorNote ? `<blockquote style="border-left:3px solid #2563eb;padding-left:12px;color:#555;">${safe(mentorNote)}</blockquote>` : ""}<p><a href="https://kalvium-portfolio.vercel.app/student/dashboard" style="display:inline-block;background-color:#16a34a;color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;">View My Dashboard</a></p><p>Best Regards,<br>Kalvium Portfolio Management</p></div>`,
      }),
    });
  } catch (err) {
    console.warn("[EXCEPTION DECISION EMAIL] failed:", err?.message || err);
  }
}

export default router;