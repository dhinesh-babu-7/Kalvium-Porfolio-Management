import express from "express";
import { supabaseAdmin } from "../config/supabase.js";

const router = express.Router();

// ============================================================
// CONFIG
// ============================================================

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getRandomDelay = (min = 1500, max = 3000) =>
  Math.floor(Math.random() * (max - min + 1)) + min;

const MAX_RETRIES = 3;

const LEETCODE_GRAPHQL_URL = "https://leetcode.com/graphql";

const RAPID_SOLVE_SECONDS = 0;

// ============================================================
// CALENDAR-DAY INACTIVITY HELPERS
// ============================================================
// The daily report must reason in CALENDAR days, not a rolling
// 24h window. A rolling window mislabels a student who solved
// yesterday as "1 day inactive" the moment the cron runs more
// than 24h after that solve (e.g. solved 10/10 09:00, cron runs
// 11/10 10:00 => 25h => wrongly "1 day inactive"). Calendar math
// keeps "solved yesterday" active (0 days) and only starts
// counting once a full calendar day with no solve has passed.
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const startOfLocalDay = (value) => {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

// Whole calendar days of inactivity (completed days with no solve,
// counting up to yesterday). Returns null when there is no valid
// recorded solve. "Solved today" or "solved yesterday" => 0 (active).
const getCalendarDaysInactive = (lastSolvedAt, now = Date.now()) => {
  if (!lastSolvedAt) return null;
  const solvedTime = new Date(lastSolvedAt).getTime();
  if (Number.isNaN(solvedTime)) return null;
  const dayDiff =
    (startOfLocalDay(now) - startOfLocalDay(solvedTime)) / ONE_DAY_MS;
  // Subtract 1 so "solved yesterday" reads as 0 inactive days, not 1.
  return Math.max(0, Math.round(dayDiff) - 1);
};


// ============================================================
// VALIDATE LEETCODE USERNAME
// ============================================================

const isValidLeetCodeUsername = (username) =>
  /^[a-zA-Z0-9_-]{1,30}$/.test(username);

// ============================================================
// DAILY SNAPSHOTS (monthly consistency graph)
// One row per student per Asia/Kolkata calendar day in
// leetcode_daily_snapshots. Written by POST /cron/update-leetcode
// using data the cron ALREADY fetched — zero extra LeetCode calls.
// The Assigned tab monthly graph reads these rows (+ a live
// overlay, so late-approved exceptions still colour past days).
// ============================================================

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const getISTDateParts = (value) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
  };
};

const getISTDateString = (value = Date.now()) => {
  const { year, month, day } = getISTDateParts(value);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

// UTC bounds of an IST calendar day, for Supabase range queries on
// submitted_at (stored as UTC timestamptz).
const getISTDayBoundsUTC = (dateStr) => {
  const [y, m, d] = dateStr.split("-").map(Number);
  const startUTC = Date.UTC(y, m - 1, d) - IST_OFFSET_MS;
  return {
    startISO: new Date(startUTC).toISOString(),
    endISO: new Date(startUTC + ONE_DAY_MS).toISOString(),
  };
};

const addDaysToDateStr = (dateStr, days) => {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * ONE_DAY_MS)
    .toISOString()
    .slice(0, 10);
};

// Does any approved exception window cover this IST calendar day?
// Mirrors the window rule used for inactivity emails.
const doesExceptionCoverDay = (rows = [], dayDateStr) => {
  if (!dayDateStr) return false;
  return (rows || []).some((row) => {
    if (!row?.reviewed_at) return false;
    const reviewedDateStr = getISTDateString(row.reviewed_at);
    const days = Number(row.requested_days) || 30;
    const endDateStr = addDaysToDateStr(reviewedDateStr, days - 1);
    return reviewedDateStr <= dayDateStr && dayDateStr <= endDateStr;
  });
};

const countSubmissionsForISTDay = async (db, userId, dateStr) => {
  if (!db || !userId || !dateStr) return 0;
  const { startISO, endISO } = getISTDayBoundsUTC(dateStr);
  const { count, error } = await db
    .from("leetcode_submissions")
    .select("submission_id", { count: "exact", head: true })
    .eq("user_id", userId)
    .gte("submitted_at", startISO)
    .lt("submitted_at", endISO);
  if (error) throw error;
  return count ?? 0;
};

const writeDailySnapshot = async ({
  userId,
  profileId = null,
  totalSolved = 0,
  exceptionRowsForUser = [],
  dateStr = getISTDateString(),
}) => {
  if (!supabaseAdmin || !userId || !dateStr) return { written: false };
  let solvedCount = 0;
  try {
    solvedCount = await countSubmissionsForISTDay(supabaseAdmin, userId, dateStr);
  } catch (error) {
    console.warn(`[SNAPSHOT] Count failed for ${userId} on ${dateStr}:`, error.message);
    solvedCount = 0;
  }
  const hadException = doesExceptionCoverDay(exceptionRowsForUser, dateStr);
  // profiles.id values are integers-as-strings ("66", "96") but the
  // leetcode_daily_snapshots.profile_id column is UUID in prod.
  // Sending a non-UUID aborts the whole upsert, so only pass through
  // real UUIDs and store null otherwise. Nothing reads profile_id
  // (monthly API queries by user_id + date), so null loses nothing.
  const safeProfileId =
    typeof profileId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(profileId)
      ? profileId
      : null;
  const row = {
    user_id: userId,
    profile_id: safeProfileId,
    date: dateStr,
    total_solved: Number(totalSolved) || 0,
    solved_count: solvedCount,
    did_solve: solvedCount > 0,
    had_exception: hadException,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin
    .from("leetcode_daily_snapshots")
    .upsert(row, { onConflict: "user_id,date" });
  if (error) throw error;
  return { written: true, solvedCount, hadException };
};

// ============================================================
// EXTRACT LEETCODE USERNAME
// ============================================================

const extractUsername = (input) => {
  if (!input) return null;

  const cleanInput = input.trim().split("?")[0].split("#")[0];

  try {
    if (cleanInput.includes("leetcode.com")) {
      const match = cleanInput.match(/leetcode\.com\/(?:u\/)?([^/]+)/);

      return match?.[1]?.replace(/\/$/, "") || null;
    }

    return cleanInput.replace(/\/$/, "");
  } catch (error) {
    console.error("[USERNAME EXTRACTION ERROR]", {
      input,
      message: error.message,
    });

    return null;
  }
};

// ============================================================
// SUPABASE ERROR LOGGER
// ============================================================

const logSupabaseError = (context, error, extra = {}) => {
  console.error("\n[SUPABASE ERROR]");
  console.error(`Context : ${context}`);

  console.error(
    JSON.stringify(
      {
        ...extra,
        code: error?.code,
        message: error?.message,
        details: error?.details,
        hint: error?.hint,
      },
      null,
      2,
    ),
  );

  console.error("-----------------------------------------------");
};

// ============================================================
// FIND RAPID SUBMISSIONS
// ============================================================

function findRapidSubmissionIds(submissions) {
  const rapidIds = new Set();

  if (!submissions || submissions.length < 2) {
    return rapidIds;
  }

  const sorted = [...submissions]
    .filter((submission) => submission?.id && submission?.timestamp)
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));

  for (let i = 1; i < sorted.length; i++) {
    const previous = Number(sorted[i - 1].timestamp);

    const current = Number(sorted[i].timestamp);

    const difference = current - previous;

    if (difference >= 0 && difference < RAPID_SOLVE_SECONDS) {
      const previousId = String(sorted[i - 1].id);

      const currentId = String(sorted[i].id);

      rapidIds.add(previousId);
      rapidIds.add(currentId);

      console.log(
        `[RAPID SOLVE DETECTED] ` +
          `${sorted[i - 1].titleSlug} <-> ` +
          `${sorted[i].titleSlug} | ` +
          `${difference}s apart`,
      );
    }
  }

  return rapidIds;
}

// ============================================================
// SAVE LEETCODE SUBMISSIONS
// ============================================================

async function saveLeetCodeSubmissions(userId, username, submissions) {
  if (!userId) {
    console.error("[SUBMISSIONS] Missing userId");

    return {
      success: false,
      count: 0,
    };
  }

  if (!Array.isArray(submissions) || submissions.length === 0) {
    console.log(`[SUBMISSIONS] ${username} | No recent accepted submissions`);

    return {
      success: true,
      count: 0,
    };
  }

  console.log(
    `[SUBMISSIONS] ${username} | Found ${submissions.length} accepted submissions`,
  );

  // ----------------------------------------------------------
  // Detect suspicious rapid submissions
  // ----------------------------------------------------------

  const rapidIds = findRapidSubmissionIds(submissions);

  // ----------------------------------------------------------
  // Get existing submissions
  // ----------------------------------------------------------

  const submissionIds = submissions
    .map((submission) => String(submission.id))
    .filter(Boolean);

  const { data: existingSubmissions, error: existingError } =
    await supabaseAdmin
      .from("leetcode_submissions")
      .select(
        `
      submission_id,
      review_status,
      flag_reason
    `,
      )
      .eq("user_id", userId)
      .in("submission_id", submissionIds);

  if (existingError) {
    logSupabaseError("Fetching existing submissions", existingError, {
      userId,
      username,
    });

    return {
      success: false,
      count: 0,
    };
  }

  const existingMap = {};

  for (const existing of existingSubmissions || []) {
    existingMap[String(existing.submission_id)] = existing;
  }

  // ----------------------------------------------------------
  // Build rows
  // ----------------------------------------------------------

  const rows = submissions.map((submission) => {
    const submissionId = String(submission.id);

    const isRapid = rapidIds.has(submissionId);

    const existing = existingMap[submissionId];

    let reviewStatus = existing?.review_status || "approved";

    let flagReason = existing?.flag_reason || null;

    let status = existing?.status || "ACCEPTED";

    const alreadyReviewed =
      existing?.review_status === "approved" ||
      existing?.review_status === "rejected";

    if (false && isRapid && !alreadyReviewed) {
      reviewStatus = "pending";

      flagReason = "Rapid submission pattern detected";

      status = "PENDING_REVIEW";
    }

    return {
      user_id: userId,

      leetcode_username: username,

      submission_id: submissionId,

      title_slug: submission.titleSlug || null,

      difficulty: submission.difficulty || null,

      submitted_at: submission.timestamp
        ? new Date(Number(submission.timestamp) * 1000).toISOString()
        : null,

      status,

      flag_reason: flagReason,

      review_status: reviewStatus,

      created_at: new Date().toISOString(),
    };
  });

  // ----------------------------------------------------------
  // UPSERT
  // ----------------------------------------------------------

  const { data, error } = await supabaseAdmin
    .from("leetcode_submissions")
    .upsert(rows, {
      onConflict: "user_id,submission_id",
    })
    .select();

  if (error) {
    logSupabaseError("Saving LeetCode submissions", error, {
      userId,
      username,
      submissionCount: rows.length,
    });

    return {
      success: false,
      count: 0,
    };
  }

  console.log(
    `[SUBMISSIONS SAVED] ${username} | ${data?.length || rows.length} records`,
  );

  if (rapidIds.size > 0) {
    console.log(
      `[CHEAT DETECTION] ${username} | ${rapidIds.size} submissions flagged`,
    );
  }

  return {
    success: true,
    count: data?.length || rows.length,
    rapidCount: rapidIds.size,
  };
}

// ============================================================
// UPDATE LEADERBOARD SUSPENSION STATUS
// ============================================================

async function updateLeaderboardSuspensionStatus(userId, profileId) {
  try {
    const { data: pendingReviews, error: pendingError } = await supabaseAdmin
      .from("leetcode_submissions")
      .select("id")
      .eq("user_id", userId)
      .eq("review_status", "pending")
      .limit(1);

    if (pendingError) {
      logSupabaseError("Suspension check failed", pendingError, {
        userId,
        profileId,
      });

      return false;
    }

    const hasPendingReviews =
      Array.isArray(pendingReviews) && pendingReviews.length > 0;

    const { error: updateError } = await supabaseAdmin
      .from("leetcode_leaderboard")
      .update({
        is_suspended: hasPendingReviews,

        suspension_reason: hasPendingReviews
          ? "Pending mentor review for suspicious submission patterns"
          : null,

        updated_at: new Date().toISOString(),
      })
      .eq("profile_id", profileId);

    if (updateError) {
      logSupabaseError("Updating leaderboard suspension", updateError, {
        userId,
        profileId,
        hasPendingReviews,
      });

      return false;
    }

    if (hasPendingReviews) {
      console.log(
        `[SUSPENSION] user_id: ${userId} | Suspended until mentor review`,
      );
    } else {
      console.log(`[SUSPENSION LIFTED] user_id: ${userId}`);
    }

    return true;
  } catch (error) {
    console.error(`[SUSPENSION EXCEPTION] user_id: ${userId}`, error.message);

    return false;
  }
}

// ============================================================
// MENTOR REVIEW QUEUE
// ============================================================

router.get("/queue", async (req, res) => {
  try {
    console.log("[MENTOR REVIEW] Fetching pending submissions...");

    const { data: submissions, error: submissionError } = await supabaseAdmin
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
          status,
          flag_reason,
          review_status,
          created_at
        `,
      )
      .eq("review_status", "pending")
      .order("submitted_at", {
        ascending: false,
      });

    if (submissionError) {
      logSupabaseError("Fetching pending submissions", submissionError);

      return res.status(500).json({
        error: "Failed to fetch mentor review queue",
      });
    }

    if (!submissions || submissions.length === 0) {
      return res.status(200).json({
        reviews: [],
      });
    }

    const studentIds = [
      ...new Set(
        submissions.map((submission) => submission.user_id).filter(Boolean),
      ),
    ];

    const { data: profiles, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select(
        `
          user_id,
          name,
          avatar_url
        `,
      )
      .in("user_id", studentIds);

    if (profileError) {
      logSupabaseError("Fetching student profiles", profileError);

      return res.status(500).json({
        error: "Failed to fetch student profiles",
      });
    }

    const profileMap = {};

    for (const profile of profiles || []) {
      profileMap[profile.user_id] = profile;
    }

    const { data: squadStudents, error: squadError } = await supabaseAdmin
      .from("squad_students")
      .select(
        `
          student_user_id,
          squad_id
        `,
      )
      .in("student_user_id", studentIds);

    if (squadError) {
      logSupabaseError("Fetching student squads", squadError);

      return res.status(500).json({
        error: "Failed to fetch student squads",
      });
    }

    const squadMap = {};

    for (const squad of squadStudents || []) {
      squadMap[squad.student_user_id] = squad.squad_id;
    }

    const { data: leaderboardRecords, error: leaderboardError } =
      await supabaseAdmin
        .from("leetcode_leaderboard")
        .select(
          `
          user_id,
          easy_solved,
          medium_solved,
          hard_solved,
          total_solved,
          score,
          ranking,
          leetcode_username
        `,
        )
        .in("user_id", studentIds);

    if (leaderboardError) {
      logSupabaseError("Fetching leaderboard data", leaderboardError);

      return res.status(500).json({
        error: "Failed to fetch leaderboard data",
      });
    }

    const leaderboardMap = {};

    for (const leaderboard of leaderboardRecords || []) {
      leaderboardMap[leaderboard.user_id] = leaderboard;
    }

    const studentMap = {};

    for (const submission of submissions) {
      const userId = submission.user_id;

      const profile = profileMap[userId];

      const leaderboard = leaderboardMap[userId];

      if (!studentMap[userId]) {
        studentMap[userId] = {
          student_user_id: userId,

          name: profile?.name || "Student",

          avatar_url: profile?.avatar_url || null,

          squad_id: squadMap[userId] || null,

          leetcode_username:
            leaderboard?.leetcode_username ||
            submission.leetcode_username ||
            "unknown",

          easy_solved: leaderboard?.easy_solved || 0,

          medium_solved: leaderboard?.medium_solved || 0,

          hard_solved: leaderboard?.hard_solved || 0,

          total_solved: leaderboard?.total_solved || 0,

          score: leaderboard?.score || 0,

          ranking: leaderboard?.ranking || 0,

          pending_review_count: 0,

          submissions: [],
        };
      }

      studentMap[userId].pending_review_count++;

      studentMap[userId].submissions.push({
        id: submission.id,

        submission_id: submission.submission_id,

        title_slug: submission.title_slug,

        difficulty: submission.difficulty,

        submitted_at: submission.submitted_at,

        status: submission.status,

        flag_reason: submission.flag_reason,

        review_status: submission.review_status,

        created_at: submission.created_at,
      });
    }

    const reviews = Object.values(studentMap);

    console.log(`[MENTOR REVIEW] ${reviews.length} students pending`);

    return res.status(200).json({
      reviews,
    });
  } catch (error) {
    console.error("[MENTOR REVIEW QUEUE EXCEPTION]", error);

    return res.status(500).json({
      error: "Internal server error",
    });
  }
});

// ============================================================
// APPROVE MENTOR REVIEW
// ============================================================

router.patch("/:studentUserId/approve", async (req, res) => {
  const { studentUserId } = req.params;

  if (!studentUserId) {
    return res.status(400).json({
      error: "Student user ID is required",
    });
  }

  try {
    console.log(`[MENTOR REVIEW] Approving submissions for ${studentUserId}`);

    const { data, error } = await supabaseAdmin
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
      logSupabaseError("Approving mentor review", error, {
        studentUserId,
      });

      return res.status(500).json({
        error: "Failed to approve submissions",
      });
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("user_id", studentUserId)
      .maybeSingle();

    if (profileError) {
      logSupabaseError("Fetching profile for approval", profileError, {
        studentUserId,
      });
    }

    if (profile?.id) {
      await updateLeaderboardSuspensionStatus(studentUserId, profile.id);
    }

    console.log(`[MENTOR REVIEW] Approved ${data?.length || 0} submissions`);

    return res.status(200).json({
      message: "Submissions approved successfully",

      updatedCount: data?.length || 0,

      reviews: data || [],
    });
  } catch (error) {
    console.error("[APPROVE REVIEW EXCEPTION]", error);

    return res.status(500).json({
      error: "Internal server error",
    });
  }
});

// ============================================================
// REJECT MENTOR REVIEW
// ============================================================

router.patch("/:studentUserId/reject", async (req, res) => {
  const { studentUserId } = req.params;

  if (!studentUserId) {
    return res.status(400).json({
      error: "Student user ID is required",
    });
  }

  try {
    console.log(`[MENTOR REVIEW] Rejecting submissions for ${studentUserId}`);

    const { data, error } = await supabaseAdmin
      .from("leetcode_submissions")
      .update({
        review_status: "rejected",

        status: "REJECTED",
      })
      .eq("user_id", studentUserId)
      .eq("review_status", "pending")
      .select();

    if (error) {
      logSupabaseError("Rejecting mentor review", error, {
        studentUserId,
      });

      return res.status(500).json({
        error: "Failed to reject submissions",
      });
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("user_id", studentUserId)
      .maybeSingle();

    if (profileError) {
      logSupabaseError("Fetching profile for rejection", profileError, {
        studentUserId,
      });
    }

    if (profile?.id) {
      await updateLeaderboardSuspensionStatus(studentUserId, profile.id);
    }

    console.log(`[MENTOR REVIEW] Rejected ${data?.length || 0} submissions`);

    return res.status(200).json({
      message: "Submissions rejected successfully",

      updatedCount: data?.length || 0,

      reviews: data || [],
    });
  } catch (error) {
    console.error("[REJECT REVIEW EXCEPTION]", error);

    return res.status(500).json({
      error: "Internal server error",
    });
  }
});

// ============================================================
// PUBLIC LEADERBOARD
// ============================================================

router.get("/leetcode-leaderboard", async (req, res) => {
  try {
    const { data: leaderboardData, error: leaderboardError } =
      await supabaseAdmin
        .from("leetcode_leaderboard")
        .select(
          `
          id,
          profile_id,
          user_id,
          leetcode_username,
          easy_solved,
          medium_solved,
          hard_solved,
          total_solved,
          ranking,
          score,
          updated_at,
          last_solved_at,
          is_leetcode_active,
          is_suspended,
          suspension_reason
        `,
        )
        .order("score", {
          ascending: false,
        });

    if (leaderboardError) {
      logSupabaseError("Fetching public leaderboard", leaderboardError);

      return res.status(400).json({
        error: leaderboardError.message,
      });
    }

    if (!leaderboardData || leaderboardData.length === 0) {
      return res.json([]);
    }

    const userIds = leaderboardData.map((row) => row.user_id).filter(Boolean);

    const { data: profiles, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select(
        `
          user_id,
          name,
          squad_id,
          avatar_url
        `,
      )
      .in("user_id", userIds);

    if (profileError) {
      logSupabaseError("Fetching leaderboard profiles", profileError);
    }

    const profileMap = {};

    for (const profile of profiles || []) {
      profileMap[profile.user_id] = profile;
    }

    const { data: pendingSubmissions, error: pendingError } =
      await supabaseAdmin
        .from("leetcode_submissions")
        .select("user_id")
        .eq("review_status", "pending");

    if (pendingError) {
      logSupabaseError("Fetching pending submissions", pendingError);

      return res.status(400).json({
        error: pendingError.message,
      });
    }

    const pendingCountMap = {};

    for (const submission of pendingSubmissions || []) {
      const userId = submission.user_id;

      if (!userId) continue;

      pendingCountMap[userId] = (pendingCountMap[userId] || 0) + 1;
    }

    const result = leaderboardData
      .map((entry) => {
        const pendingReviewCount = pendingCountMap[entry.user_id] || 0;

        const profile = profileMap[entry.user_id] || {};

        return {
          ...entry,

          profiles: profile,

          pending_review_count: pendingReviewCount,

          is_under_review: pendingReviewCount > 0,
        };
      })
      .filter((student) => !student.is_under_review && !student.is_suspended)
      .sort((a, b) => Number(b.score || 0) - Number(a.score || 0));

    console.log(
      `[PUBLIC LEADERBOARD] Total: ${leaderboardData.length} | Visible: ${result.length} | Pending: ${
        pendingSubmissions?.length || 0
      }`,
    );

    return res.status(200).json(result);
  } catch (error) {
    console.error("[PUBLIC LEADERBOARD ERROR]", error);

    return res.status(500).json({
      error: "Internal Server Error",

      details: error.message,
    });
  }
});

// ============================================================
// NOTIFY MENTORS
// ============================================================

async function notifyMentorsAboutInactiveStudents() {
  console.log("\n[EMAIL SYSTEM] Starting mentor notifications...");

  try {
    const { data: inactiveRecords, error: inactiveError } = await supabaseAdmin
      .from("leetcode_leaderboard")
      .select(
        `
        user_id,
        last_solved_at
      `,
      )
      .eq("is_leetcode_active", false);

    if (inactiveError) {
      throw inactiveError;
    }

    console.log(
      `[EMAIL SYSTEM] Inactive students: ${inactiveRecords?.length || 0}`,
    );

    const { data: assignments, error: assignmentError } = await supabaseAdmin
      .from("squad_students")
      .select("student_user_id, mentor_user_id");

    if (assignmentError) {
      throw assignmentError;
    }

    if (!assignments || assignments.length === 0) {
      console.log("[EMAIL SYSTEM] No mentor-student assignments found.");

      return;
    }

    const studentToMentorsMap = {};
    const allAssignedStudentUserIds = new Set();

    for (const assignment of assignments) {
      const studentId = assignment.student_user_id;

      const mentorId = assignment.mentor_user_id;

      if (!studentId || !mentorId) {
        continue;
      }

      if (!studentToMentorsMap[studentId]) {
        studentToMentorsMap[studentId] = [];
      }

      if (!studentToMentorsMap[studentId].includes(mentorId)) {
        studentToMentorsMap[studentId].push(mentorId);
      }

      allAssignedStudentUserIds.add(studentId);
    }

    const { data: allStudentProfiles, error: profilesError } =
      await supabaseAdmin
        .from("profiles")
        .select("user_id, name, kalvium_email, leetcode")
        .in("user_id", Array.from(allAssignedStudentUserIds));

    if (profilesError) {
      throw profilesError;
    }

    const missingProfileStudents = (allStudentProfiles || []).filter(
      (profile) => !profile.leetcode || profile.leetcode.trim() === "",
    );

    console.log(
      `[EMAIL SYSTEM] Students without LeetCode profile: ${missingProfileStudents.length}`,
    );

    // --------------------------------------------------------
    // 5b. ACTIVE LEETCODE EXCEPTIONS
    // A student whose mentor approved an exception (and whose
    // requested_days window is still open) is intentionally
    // inactive — surface that in the report so the mentor does
    // not chase them. Mirrors the accepted/active logic in the
    // student GET /exception-request route.
    // --------------------------------------------------------
    const exceptionByUser = {};
    const inactiveUserIds = [
      ...new Set((inactiveRecords || []).map((r) => r.user_id).filter(Boolean)),
    ];

    if (inactiveUserIds.length > 0) {
      try {
        const { data: exceptionRows, error: exceptionError } =
          await supabaseAdmin
            .from("leetcode_exception_requests")
            .select(
              "student_user_id, requested_days, reviewed_at, updated_at, created_at",
            )
            .eq("status", "approved")
            .in("student_user_id", inactiveUserIds);

        if (exceptionError) throw exceptionError;

        const nowMsLocal = Date.now();
        const DAY_MS_LOCAL = 24 * 60 * 60 * 1000;

        for (const row of exceptionRows || []) {
          if (!row?.student_user_id) continue;
          // Rows without requested_days (pre-migration) keep a 30-day window.
          const days = Number(row.requested_days) || 30;
          const reviewedMs = Date.parse(
            row.reviewed_at || row.updated_at || row.created_at || "",
          );
          const expiresMs =
            (Number.isFinite(reviewedMs) ? reviewedMs : nowMsLocal) +
            days * DAY_MS_LOCAL;
          if (expiresMs <= nowMsLocal) continue; // expired → no longer excused

          const current = exceptionByUser[row.student_user_id];
          if (!current || expiresMs > current.expiresMs) {
            exceptionByUser[row.student_user_id] = { expiresMs, days };
          }
        }

        console.log(
          `[EMAIL SYSTEM] Students with active accepted exception: ${Object.keys(exceptionByUser).length}`,
        );
      } catch (err) {
        if (!String(err?.message || "").includes("leetcode_exception_requests")) {
          console.error(
            "[EMAIL SYSTEM] Exception lookup failed:",
            err.message,
          );
        }
        // Best effort: the report still sends without the annotation.
      }
    }

    const mentorIdsToNotify = new Set();

    for (const record of inactiveRecords || []) {
      const mentorIds = studentToMentorsMap[record.user_id] || [];

      for (const mentorId of mentorIds) {
        mentorIdsToNotify.add(mentorId);
      }
    }

    for (const student of missingProfileStudents) {
      const mentorIds = studentToMentorsMap[student.user_id] || [];

      for (const mentorId of mentorIds) {
        mentorIdsToNotify.add(mentorId);
      }
    }

    if (mentorIdsToNotify.size === 0) {
      console.log("[EMAIL SYSTEM] No mentors require notification.");

      return;
    }

    const { data: mentorProfiles, error: mentorProfilesError } = await supabaseAdmin
      .from("profiles")
      .select("user_id, email_daily_report_enabled")
      .in("user_id", Array.from(mentorIdsToNotify));

    if (mentorProfilesError) {
      throw mentorProfilesError;
    }

    const mentorEmailPreferenceById = new Map(
      (mentorProfiles || []).map((profile) => [
        String(profile.user_id),
        profile.email_daily_report_enabled !== false,
      ]),
    );

    // --------------------------------------------------------
    // 6. GET MENTOR DATA FROM SUPABASE AUTH ADMIN
    // --------------------------------------------------------

    const mentorDataMap = {};

    for (const mentorId of mentorIdsToNotify) {
      try {
        const { data: authData, error: authError } =
          await supabaseAdmin.auth.admin.getUserById(mentorId);

        if (authError || !authData?.user) {
          console.error(
            `[EMAIL SYSTEM] Could not fetch auth user for mentor ${mentorId}:`,
            authError?.message,
          );

          continue;
        }

        const user = authData.user;

        mentorDataMap[mentorId] = {
          id: mentorId,

          name:
            user.user_metadata?.name ||
            user.user_metadata?.full_name ||
            user.raw_user_meta_data?.name ||
            "Mentor",

          kalvium_email: user.email,

          email_daily_report_enabled:
            mentorEmailPreferenceById.get(String(mentorId)) ?? true,
        };
      } catch (err) {
        console.error(
          `[EMAIL SYSTEM EXCEPTION] Error fetching auth user ${mentorId}:`,
          err.message,
        );
      }
    }

    // --------------------------------------------------------
    // 7. GROUP BY MENTOR
    // --------------------------------------------------------

    const groupedByMentor = {};

    const nowMs = Date.now();

    for (const record of inactiveRecords || []) {
      const assignedMentors = studentToMentorsMap[record.user_id] || [];

      const lastSolvedDate = record.last_solved_at
        ? new Date(record.last_solved_at)
        : null;

      // Calendar-day inactivity: a student who solved yesterday reads as
      // active (0 days), so they are never mislabeled "1 day inactive".
      const daysInactive = getCalendarDaysInactive(record.last_solved_at, nowMs);

      // Students who solved today or yesterday are active — keep them out of
      // the inactivity report entirely.
      if (daysInactive !== null && daysInactive <= 0) {
        continue;
      }

      const studentProfile = (allStudentProfiles || []).find(
        (profile) => profile.user_id === record.user_id,
      );

      const exception = exceptionByUser[record.user_id];

      const student = {
        userId: record.user_id,

        name: studentProfile?.name || "Student",

        email: studentProfile?.kalvium_email || "Unknown",

        lastSolved: lastSolvedDate
          ? lastSolvedDate.toLocaleDateString()
          : "Never / Unknown",

        daysInactive: daysInactive !== null ? daysInactive : "Unknown",

        // Accepted exception shields this inactivity — the mentor sees the
        // "accepted" badge in the email instead of chasing the student.
        hasAcceptedException: !!exception,

        exceptionUntil: exception
          ? new Date(exception.expiresMs).toLocaleDateString()
          : null,
      };

      for (const mentorId of assignedMentors) {
        const mentor = mentorDataMap[mentorId];

        if (!mentor) continue;
        if (!mentor.email_daily_report_enabled) continue;

        const mentorEmail = mentor.kalvium_email;

        if (!mentorEmail) continue;

        if (!groupedByMentor[mentorEmail]) {
          groupedByMentor[mentorEmail] = {
            mentorName: mentor.name || "Mentor",

            sevenDaysPlus: [],

            oneToSixDays: [],

            missingProfile: [],
          };
        }

        if (daysInactive === null || daysInactive >= 7) {
          groupedByMentor[mentorEmail].sevenDaysPlus.push(student);
        } else {
          groupedByMentor[mentorEmail].oneToSixDays.push(student);
        }
      }
    }

    // --------------------------------------------------------
    // 8. MISSING PROFILE
    // --------------------------------------------------------

    for (const student of missingProfileStudents) {
      const assignedMentors = studentToMentorsMap[student.user_id] || [];

      for (const mentorId of assignedMentors) {
        const mentor = mentorDataMap[mentorId];

        if (!mentor) continue;
        if (!mentor.email_daily_report_enabled) continue;

        const mentorEmail = mentor.kalvium_email;

        if (!mentorEmail) continue;

        if (!groupedByMentor[mentorEmail]) {
          groupedByMentor[mentorEmail] = {
            mentorName: mentor.name || "Mentor",

            sevenDaysPlus: [],

            oneToSixDays: [],

            missingProfile: [],
          };
        }

        const alreadyExists = groupedByMentor[mentorEmail].missingProfile.some(
          (item) => item.userId === student.user_id,
        );

        if (!alreadyExists) {
          groupedByMentor[mentorEmail].missingProfile.push({
            userId: student.user_id,

            name: student.name || "Student",

            email: student.kalvium_email || "Unknown",
          });
        }
      }
    }

    // --------------------------------------------------------
    // 9. SEND EMAILS
    // --------------------------------------------------------

    for (const [mentorEmail, data] of Object.entries(groupedByMentor)) {
      const renderList = (students) =>
        students
          .map(
            (student) => `
                <li>
                  <strong>${student.name}</strong>
                  (${student.email})
                  — Last active:
                  ${student.lastSolved}
                  (${student.daysInactive}
                  days inactive)${
                    student.hasAcceptedException
                      ? `<br><span style="color:#15803d; font-weight:600;">✅ LeetCode exception accepted${
                          student.exceptionUntil
                            ? ` — inactive until ${student.exceptionUntil}`
                            : ""
                        } (excused, no action needed)</span>`
                      : ""
                  }
                </li>
              `,
          )
          .join("");

      const renderMissingList = (students) =>
        students
          .map(
            (student) => `
                <li>
                  <strong>${student.name}</strong>
                  (${student.email})
                  — <em>
                    LeetCode profile URL not set
                  </em>
                </li>
              `,
          )
          .join("");

      const sevenDaysHtml = data.sevenDaysPlus.length
        ? `<ul>${renderList(data.sevenDaysPlus)}</ul>`
        : `<p><em>
              No students inactive for 7+ days.
            </em></p>`;

      const oneToSixDaysHtml = data.oneToSixDays.length
        ? `<ul>${renderList(data.oneToSixDays)}</ul>`
        : `<p><em>
              No students inactive in the 1–6 day window.
            </em></p>`;

      const missingProfileHtml = data.missingProfile.length
        ? `<ul>${renderMissingList(data.missingProfile)}</ul>`
        : `<p><em>
              All assigned squad members have configured their LeetCode profiles.
            </em></p>`;

      const totalCount =
        data.sevenDaysPlus.length +
        data.oneToSixDays.length +
        data.missingProfile.length;

      if (totalCount === 0) {
        continue;
      }

      const testEmail = process.env.TEST_EMAIL?.trim();

      const recipientEmail = testEmail || mentorEmail;

      console.log(`[EMAIL SYSTEM] Sending report to ${recipientEmail}`);

      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",

        headers: {
          accept: "application/json",

          "content-type": "application/json",

          "api-key": process.env.BREVO_API_KEY,
        },

        body: JSON.stringify({
          sender: {
            name: "Kalvium Portfolio Management",

            email: "kpm-squad@googlegroups.com",
          },

          to: [
            {
              email: recipientEmail,

              name: data.mentorName,
            },
          ],

          subject:
            "[KPM Report] - Daily Report: Squad(s) LeetCode Inactivity & Setup Summary",

          htmlContent: `
                <h3>
                  Hello ${data.mentorName},
                </h3>

                <p>
                  Here is the daily LeetCode
                  inactivity & profile setup
                  report for your squad(s):
                </p>

                <h4>
                  🚨 High Priority:
                  Inactive for 7+ Days
                  (${data.sevenDaysPlus.length})
                </h4>

                ${sevenDaysHtml}

                <h4>
                  ⚠️ Warning:
                  Inactive for 1–6 Days
                  (${data.oneToSixDays.length})
                </h4>

                ${oneToSixDaysHtml}

                <h4>
                  📝 Action Required:
                  LeetCode Profile Not Set
                  (${data.missingProfile.length})
                </h4>

                ${missingProfileHtml}

                <p>
                  Please reach out to your squad
                  members to keep them on track.
                </p>

                <p>
                  Regards,<br>
                  Kalvium Portfolio Management
                </p>
              `,
        }),
      });

      if (!response.ok) {
        let errorData;

        try {
          errorData = await response.json();
        } catch {
          errorData = await response.text();
        }

        console.error(
          `[EMAIL ERROR] Brevo API failed for ${recipientEmail}:`,
          errorData,
        );
      } else {
        console.log(
          `[EMAIL SENT] ${recipientEmail} | ${totalCount} student updates`,
        );
      }
    }

    console.log("[EMAIL SYSTEM] Finished notifications.");
  } catch (error) {
    console.error("[EMAIL SYSTEM ERROR]", error);
  }
}

// ============================================================
// NOTIFY INACTIVE STUDENTS DIRECTLY
// Sends "Leetcode Inactive Report" to inactive students
// only (is_leetcode_active = false). Active users are skipped.
// Mentor summary emails are unchanged and still sent separately.
// ============================================================

async function notifyInactiveStudentsDirectly() {
  console.log("\n[EMAIL SYSTEM] Starting inactive-student notifications...");

  try {
    const { data: inactiveRecords, error: inactiveError } = await supabaseAdmin
      .from("leetcode_leaderboard")
      .select(
        `
        user_id,
        last_solved_at
      `,
      )
      .eq("is_leetcode_active", false);

    if (inactiveError) {
      throw inactiveError;
    }

    if (!inactiveRecords || inactiveRecords.length === 0) {
      console.log("[EMAIL SYSTEM] No inactive students to notify.");

      return;
    }

    console.log(
      `[EMAIL SYSTEM] Inactive students to email: ${inactiveRecords.length}`,
    );

    const inactiveUserIds = [
      ...new Set(
        (inactiveRecords || [])
          .map((record) => record.user_id)
          .filter(Boolean),
      ),
    ];

    const { data: studentProfiles, error: profilesError } = await supabaseAdmin
      .from("profiles")
      .select("user_id, name, kalvium_email, email_inactivity_notifications_enabled")
      .in("user_id", inactiveUserIds);

    if (profilesError) {
      throw profilesError;
    }

    const profileMap = {};

    for (const profile of studentProfiles || []) {
      if (profile?.user_id) {
        profileMap[profile.user_id] = profile;
      }
    }

    const nowMs = Date.now();

    const testEmail = process.env.TEST_EMAIL?.trim();

    let sentCount = 0;

    let skippedCount = 0;

    for (const record of inactiveRecords) {
      const profile = profileMap[record.user_id];
      if (profile?.email_inactivity_notifications_enabled === false) {
        skippedCount++;
        continue;
      }

      const studentName = profile?.name?.trim() || "Student";

      let studentEmail = profile?.kalvium_email?.trim() || "";

      // Fallback to auth email when profile email is missing.
      if (!studentEmail) {
        try {
          const { data: authData, error: authError } =
            await supabaseAdmin.auth.admin.getUserById(record.user_id);

          if (!authError && authData?.user?.email) {
            studentEmail = authData.user.email;
          }
        } catch (err) {
          console.error(
            `[EMAIL SYSTEM] Could not fetch auth email for student ${record.user_id}:`,
            err.message,
          );
        }
      }

      if (!studentEmail) {
        console.warn(
          `[EMAIL SYSTEM] Skipping student ${record.user_id} — no email found.`,
        );

        skippedCount++;

        continue;
      }

      const lastSolvedDate = record.last_solved_at
        ? new Date(record.last_solved_at)
        : null;

      // Calendar-day inactivity: solving yesterday counts as active, so the
      // student is never emailed "1 day inactive" just because >24h elapsed.
      const daysInactive = getCalendarDaysInactive(record.last_solved_at, nowMs);

      // A student who solved today or yesterday is active — don't email them.
      if (daysInactive !== null && daysInactive <= 0) {
        continue;
      }

      const daysText =
        daysInactive === null
          ? "an extended period (no recorded LeetCode activity)"
          : `${daysInactive} day${daysInactive === 1 ? "" : "s"}`;

      const lastActiveText = lastSolvedDate
        ? lastSolvedDate.toLocaleDateString("en-IN", {
            weekday: "short",
            day: "numeric",
            month: "short",
            year: "numeric",
          })
        : "No recorded activity yet";

      const safeName = String(studentName)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");

      const recipientEmail = testEmail || studentEmail;

      console.log(
        `[EMAIL SYSTEM] Sending inactivity report to ${recipientEmail} (${studentName} | ${daysText})`,
      );

      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",

        headers: {
          accept: "application/json",

          "content-type": "application/json",

          "api-key": process.env.BREVO_API_KEY,
        },

        body: JSON.stringify({
          sender: {
            name: "Kalvium Portfolio Management",

            email: "kpm-squad@googlegroups.com",
          },

          to: [
            {
              email: recipientEmail,

              name: studentName,
            },
          ],

          subject: "Leetcode Inactive Report",

          htmlContent: `
                <div style="font-family: Arial, Helvetica, sans-serif; color: #333333; font-size: 14px; line-height: 1.6;">
                  <p>Hi ${safeName},</p>
                  <p>We noticed that you have been inactive for ${daysText} (last active: ${lastActiveText}).</p>
                  <p>Due to inactivity your account has been reported to your assigned mentor.</p>
                  <p>Even solving one problem today on <a href="https://leetcode.com/problemset/">LeetCode</a> will get you back on track.</p>
                  <p>You can review your activity here:</p>
                  <p><a href="https://kalvium-portfolio.vercel.app/student/dashboard" style="display: inline-block; background-color: #dc2626; color: #ffffff; text-decoration: none; padding: 10px 20px; border-radius: 6px;">View My Dashboard</a></p>
                  <p>Best Regards,<br>Kalvium Portfolio Management</p>
                </div>
              `,
        }),
      });

      if (!response.ok) {
        let errorData;

        try {
          errorData = await response.json();
        } catch {
          errorData = await response.text();
        }

        console.error(
          `[EMAIL ERROR] Brevo API failed for ${recipientEmail}:`,
          errorData,
        );
      } else {
        sentCount++;

        console.log(`[EMAIL SENT] ${recipientEmail} | ${daysText} inactive`);
      }
    }

    console.log(
      `[EMAIL SYSTEM] Finished student notifications. Sent: ${sentCount} | Skipped: ${skippedCount}`,
    );
  } catch (error) {
    console.error("[EMAIL SYSTEM ERROR] Student notifications failed:", error);
  }
}

// ============================================================
// SYNC ONE LEETCODE PROFILE
// ============================================================

async function syncSingleLeetCodeProfile(
  profileId,
  userId,
  rawLeetCodeUrl,
  maxRetries = MAX_RETRIES,
) {
  const username = extractUsername(rawLeetCodeUrl);

  console.log("\n============================================================");

  console.log("[SYNC PROFILE]");

  console.log(`Profile ID : ${profileId}`);

  console.log(`User ID    : ${userId}`);

  console.log(`Raw URL    : ${rawLeetCodeUrl}`);

  console.log(`Username   : ${username}`);

  console.log("============================================================");

  if (!username || !isValidLeetCodeUsername(username)) {
    console.warn("[INVALID LEETCODE USERNAME]", {
      profileId,
      rawLeetCodeUrl,
      username,
    });

    return {
      status: "INVALID_URL",

      username: username || rawLeetCodeUrl,
    };
  }

  const query = `
    query getUserStats(
      $username: String!
    ) {
      matchedUser(
        username: $username
      ) {
        username

        submitStatsGlobal {
          acSubmissionNum {
            difficulty
            count
          }
        }

        profile {
          ranking
        }
      }

      recentAcSubmissionList(
        username: $username
        limit: 20
      ) {
        id
        title
        titleSlug
        timestamp
        lang
      }
    }
  `;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[LEETCODE] ${username} | Request ${attempt}/${maxRetries}`);

      const response = await fetch(LEETCODE_GRAPHQL_URL, {
        method: "POST",

        headers: {
          "Content-Type": "application/json",

          Referer: "https://leetcode.com",

          "User-Agent": "Mozilla/5.0",
        },

        body: JSON.stringify({
          query,

          variables: {
            username,
          },
        }),
      });

      console.log(`[LEETCODE RESPONSE] ${username} | HTTP ${response.status}`);

      if (response.status === 429 || response.status >= 500) {
        const backoffTime = attempt * 5000;

        console.warn(`[LEETCODE RETRY] ${username} | Waiting ${backoffTime}ms`);

        if (attempt < maxRetries) {
          await delay(backoffTime);

          continue;
        }

        return {
          status: "HTTP_ERROR",

          username,

          httpCode: response.status,
        };
      }

      if (!response.ok) {
        return {
          status: "HTTP_ERROR",

          username,

          httpCode: response.status,
        };
      }

      const result = await response.json();

      if (result.errors) {
        console.error(`[LEETCODE GRAPHQL ERROR] ${username}`, result.errors);

        const errorMessage =
          result.errors[0]?.message || "Unknown GraphQL error";

        const isRateLimited = result.errors.some(
          (error) =>
            error.message?.toLowerCase().includes("rate") ||
            error.message?.toLowerCase().includes("many requests"),
        );

        if (isRateLimited && attempt < maxRetries) {
          await delay(attempt * 5000);

          continue;
        }

        return {
          status: "GRAPHQL_ERROR",

          username,

          error: errorMessage,

          details: result.errors,
        };
      }

      const matchedUser = result?.data?.matchedUser;

      if (!matchedUser) {
        console.warn(`[LEETCODE USER NOT FOUND] ${username}`);

        return {
          status: "NOT_FOUND",

          username,
        };
      }

      const submitStats = matchedUser.submitStatsGlobal?.acSubmissionNum || [];

      const totalSolved =
        submitStats.find((item) => item.difficulty === "All")?.count || 0;

      const easySolved =
        submitStats.find((item) => item.difficulty === "Easy")?.count || 0;

      const mediumSolved =
        submitStats.find((item) => item.difficulty === "Medium")?.count || 0;

      const hardSolved =
        submitStats.find((item) => item.difficulty === "Hard")?.count || 0;

      const ranking = matchedUser.profile?.ranking || 0;

      const score = easySolved + mediumSolved * 1.5 + hardSolved * 2;

      console.log("\n[LEETCODE STATS]");

      console.log(`Username : ${matchedUser.username}`);

      console.log(`Total    : ${totalSolved}`);

      console.log(`Easy     : ${easySolved}`);

      console.log(`Medium   : ${mediumSolved}`);

      console.log(`Hard     : ${hardSolved}`);

      console.log(`Score    : ${score}`);

      const recentSubmissions = result?.data?.recentAcSubmissionList || [];

      let lastSolvedAt = null;

      if (recentSubmissions.length > 0 && recentSubmissions[0]?.timestamp) {
        const unixSec = Number(recentSubmissions[0].timestamp);

        if (!Number.isNaN(unixSec) && unixSec > 0) {
          lastSolvedAt = new Date(unixSec * 1000).toISOString();
        }
      }

      const submissionResult = await saveLeetCodeSubmissions(
        userId,
        matchedUser.username,
        recentSubmissions,
      );

      if (!submissionResult.success) {
        console.warn(
          `[SUBMISSIONS WARNING] ${username} | Failed to save submissions`,
        );
      }

      if (!lastSolvedAt) {
        console.log(
          `[DB LOOKUP] Checking existing last_solved_at for ${username}`,
        );

        const { data: existingData, error: existingError } = await supabaseAdmin
          .from("leetcode_leaderboard")
          .select("last_solved_at")
          .eq("profile_id", profileId)
          .maybeSingle();

        if (existingError) {
          logSupabaseError(
            "Existing leaderboard lookup failed",
            existingError,
            {
              profileId,
              username,
            },
          );
        }

        lastSolvedAt = existingData?.last_solved_at || null;
      }

      const ONE_DAY_MS = 24 * 60 * 60 * 1000;

      const lastSolvedTime = lastSolvedAt
        ? new Date(lastSolvedAt).getTime()
        : NaN;

      const isLeetCodeActive =
        Number.isFinite(lastSolvedTime) &&
        Date.now() - lastSolvedTime <= ONE_DAY_MS;

      console.log(
        `[SUSPENSION CHECK] ${username} | Checking pending reviews...`,
      );

      const { data: pendingReviews, error: pendingReviewError } =
        await supabaseAdmin
          .from("leetcode_submissions")
          .select("id")
          .eq("user_id", userId)
          .eq("review_status", "pending")
          .limit(1);

      if (pendingReviewError) {
        logSupabaseError("Checking pending reviews", pendingReviewError, {
          userId,
          profileId,
          username,
        });

        return {
          status: "DB_ERROR",

          username,

          error: pendingReviewError.message,
        };
      }

      const hasPendingReviews =
        Array.isArray(pendingReviews) && pendingReviews.length > 0;

      const isSuspended = hasPendingReviews;

      const suspensionReason = isSuspended
        ? "Pending mentor review for suspicious submission patterns"
        : null;

      console.log(
        `[LEADERBOARD STATUS] ${username} | ` +
          `pending=${hasPendingReviews} | ` +
          `suspended=${isSuspended}`,
      );

      const upsertPayload = {
        profile_id: profileId,

        user_id: userId,

        leetcode_username: matchedUser.username,

        easy_solved: easySolved,

        medium_solved: mediumSolved,

        hard_solved: hardSolved,

        total_solved: totalSolved,

        ranking,

        score,

        updated_at: new Date().toISOString(),

        last_solved_at: lastSolvedAt,

        is_leetcode_active: isLeetCodeActive,

        is_suspended: isSuspended,

        suspension_reason: suspensionReason,
      };

      console.log(`[DB UPSERT] ${username} | Updating leetcode_leaderboard...`);

      console.log(
        `[DB UPSERT STATUS] ${username} | ` +
          `is_suspended=${isSuspended} | ` +
          `reason=${suspensionReason || "none"}`,
      );

      const { data: savedData, error: dbError } = await supabaseAdmin
        .from("leetcode_leaderboard")
        .upsert(upsertPayload, {
          onConflict: "profile_id",
        })
        .select()
        .single();

      if (dbError) {
        logSupabaseError("Leaderboard upsert failed", dbError, {
          profileId,
          userId,
          username,
          isSuspended,
          suspensionReason,
        });

        if (attempt < maxRetries) {
          console.log(
            `[DB RETRY] ${username} | Retrying leaderboard upsert...`,
          );

          await delay(2000);

          continue;
        }

        return {
          status: "DB_ERROR",

          username,

          error: dbError.message,
        };
      }

      const { data: verifiedLeaderboard, error: verifyError } =
        await supabaseAdmin
          .from("leetcode_leaderboard")
          .select(
            `
          profile_id,
          user_id,
          leetcode_username,
          score,
          is_suspended,
          suspension_reason
        `,
          )
          .eq("profile_id", profileId)
          .maybeSingle();

      if (verifyError) {
        logSupabaseError("Leaderboard verification failed", verifyError, {
          profileId,
          username,
        });
      } else {
        console.log(
          `[DB VERIFY] ${username} | ` +
            `score=${verifiedLeaderboard?.score} | ` +
            `is_suspended=${verifiedLeaderboard?.is_suspended} | ` +
            `reason=${verifiedLeaderboard?.suspension_reason || "none"}`,
        );
      }

      console.log(
        `[DB SUCCESS] ${username} | ` +
          `Score: ${score} | ` +
          `Suspended: ${isSuspended}`,
      );

      return {
        status: "SUCCESS",

        username: matchedUser.username,

        isActive: isLeetCodeActive,

        score,

        isSuspended,

        suspensionReason,

        saved: Boolean(savedData),
      };
    } catch (error) {
      console.error(`[SYNC EXCEPTION] ${username}`, error.message);

      if (attempt < maxRetries) {
        await delay(attempt * 3000);

        continue;
      }

      return {
        status: "NETWORK_ERROR",

        username,

        error: error.message,
      };
    }
  }

  return {
    status: "FAILED",

    username,

    error: "Maximum retry attempts exceeded",
  };
}

// ============================================================
// UPDATE LEETCODE LEADERBOARD
// ============================================================

router.post("/update-leetcode", async (req, res) => {
  const authHeader = req.headers.authorization;

  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    console.error("[AUTH FAILED] Invalid CRON_SECRET");

    return res.status(401).json({
      error: "Unauthorized",
    });
  }

  console.log("[AUTH SUCCESS] Cron request authenticated.");

  res.status(200).json({
    message: "Leaderboard update process started in background.",
  });

  try {
    let users = null;
    let fetchError = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      const { data, error } = await supabaseAdmin
        .from("profiles")
        .select("id, user_id, leetcode")
        .not("user_id", "is", null)
        .not("leetcode", "is", null)
        .neq("leetcode", "");

      if (!error) {
        users = data;
        break;
      }

      fetchError = error;

      logSupabaseError(`Profiles fetch attempt ${attempt}`, error);

      if (attempt < 3) {
        await delay(2000);
      }
    }

    if (!users) {
      console.error("[CRON FATAL] Unable to fetch profiles.");

      console.error(fetchError);

      return;
    }

    console.log(`[PROFILE FETCH SUCCESS] Found ${users.length} profiles.`);

    for (let index = 0; index < users.length; index++) {
      const user = users[index];

      console.log(`\n[SYNC PROGRESS] ${index + 1}/${users.length}`);

      const result = await syncSingleLeetCodeProfile(
        user.id,
        user.user_id,
        user.leetcode,
      );

      console.log(`[SYNC RESULT] ${user.leetcode} | ${result.status}`);

      await delay(getRandomDelay());
    }

    // --------------------------------------------------------
    // DAILY SNAPSHOTS (monthly consistency graph)
    // One row per student per Asia/Kolkata day in
    // leetcode_daily_snapshots. Uses data ALREADY in the DB
    // (leaderboard totals + submissions written above) + approved
    // exception windows — zero extra LeetCode requests, so no
    // additional block risk. Upsert = safe to re-run same day.
    // --------------------------------------------------------
    try {
      const snapshotDateStr = getISTDateString();
      console.log(`\n[SNAPSHOT] Writing daily snapshots for ${snapshotDateStr}...`);

      const studentUserIds = users.map((u) => u.user_id).filter(Boolean);

      const { data: totalsRows } = await supabaseAdmin
        .from("leetcode_leaderboard")
        .select("user_id, profile_id, total_solved")
        .in("user_id", studentUserIds);

      const totalsByUser = {};
      for (const row of totalsRows || []) {
        if (row?.user_id) totalsByUser[row.user_id] = row;
      }

      let exceptionByUserSnapshot = {};
      try {
        const { data: approvedExceptions } = await supabaseAdmin
          .from("leetcode_exception_requests")
          .select("student_user_id, requested_days, reviewed_at, updated_at, created_at")
          .eq("status", "approved")
          .in("student_user_id", studentUserIds);
        for (const row of approvedExceptions || []) {
          if (!row?.student_user_id) continue;
          if (!exceptionByUserSnapshot[row.student_user_id]) {
            exceptionByUserSnapshot[row.student_user_id] = [];
          }
          exceptionByUserSnapshot[row.student_user_id].push(row);
        }
      } catch (exceptionFetchError) {
        console.warn("[SNAPSHOT] Exception fetch failed (continuing without exception flags):", exceptionFetchError.message);
      }

      const profileIdByUserId = {};
      for (const u of users) {
        if (u?.user_id) profileIdByUserId[u.user_id] = u.id;
      }

      let snapshotOk = 0;
      let snapshotFail = 0;
      for (const userId of studentUserIds) {
        try {
          const totals = totalsByUser[userId] || {};
          const snapResult = await writeDailySnapshot({
            userId,
            profileId: totals.profile_id ?? profileIdByUserId[userId] ?? null,
            totalSolved: totals.total_solved ?? 0,
            exceptionRowsForUser: exceptionByUserSnapshot[userId] || [],
            dateStr: snapshotDateStr,
          });
          // writeDailySnapshot can return { written: false } without
          // throwing (e.g. missing service key) — count honestly.
          if (snapResult?.written) {
            snapshotOk++;
          } else {
            snapshotFail++;
          }
        } catch (snapshotError) {
          snapshotFail++;
          // Missing table (migration not run yet) → log once, don't fail cron.
          if (String(snapshotError.message || "").includes("leetcode_daily_snapshots")) {
            console.warn(
              "[SNAPSHOT] Table leetcode_daily_snapshots missing — run migrations/add_daily_snapshots.sql. Skipping snapshots.",
            );
            break;
          }
          console.warn(`[SNAPSHOT] Failed for ${userId}:`, snapshotError.message);
        }
      }
      console.log(`[SNAPSHOT] Done: ${snapshotOk} written, ${snapshotFail} failed.`);
    } catch (snapshotFatal) {
      console.warn("[SNAPSHOT] Snapshot pass failed (leaderboard + emails unaffected):", snapshotFatal.message);
    }

    await notifyMentorsAboutInactiveStudents();

    await notifyInactiveStudentsDirectly();

    console.log(`\nFinished: ${new Date().toISOString()}`);

    console.log("============================================================");
  } catch (error) {
    console.error("\n[CRON FATAL EXCEPTION]");

    console.error({
      message: error.message,

      stack: error.stack,
    });
  }
});

// ============================================================
// MANUAL SNAPSHOT TRIGGER (backfill / testing)
// POST /cron/snapshot-daily?date=YYYY-MM-DD — same snapshot pass
// as the daily cron, but runnable on demand (e.g. after running
// the migration, or to backfill a missed day). Auth: CRON_SECRET.
// ============================================================

const runSnapshotPass = async (dateStr) => {
  const targetDate = dateStr || getISTDateString();
  const { data: users, error: usersError } = await supabaseAdmin
    .from("profiles")
    .select("id, user_id, leetcode")
    .not("user_id", "is", null)
    .not("leetcode", "is", null)
    .neq("leetcode", "");
  if (usersError) throw usersError;

  const studentUserIds = (users || []).map((u) => u.user_id).filter(Boolean);

  const { data: totalsRows } = await supabaseAdmin
    .from("leetcode_leaderboard")
    .select("user_id, profile_id, total_solved")
    .in("user_id", studentUserIds.length > 0 ? studentUserIds : ["__none__"]);

  const totalsByUser = {};
  for (const row of totalsRows || []) {
    if (row?.user_id) totalsByUser[row.user_id] = row;
  }

  let exceptionByUser = {};
  try {
    const { data: approvedExceptions } = await supabaseAdmin
      .from("leetcode_exception_requests")
      .select("student_user_id, requested_days, reviewed_at, updated_at, created_at")
      .eq("status", "approved")
      .in("student_user_id", studentUserIds.length > 0 ? studentUserIds : ["__none__"]);
    for (const row of approvedExceptions || []) {
      if (!row?.student_user_id) continue;
      if (!exceptionByUser[row.student_user_id]) exceptionByUser[row.student_user_id] = [];
      exceptionByUser[row.student_user_id].push(row);
    }
  } catch {
    exceptionByUser = {};
  }

  const profileIdByUserId = {};
  for (const u of users || []) {
    if (u?.user_id) profileIdByUserId[u.user_id] = u.id;
  }

  let written = 0;
  const errors = [];
  for (const userId of studentUserIds) {
    try {
      const totals = totalsByUser[userId] || {};
      await writeDailySnapshot({
        userId,
        profileId: totals.profile_id ?? profileIdByUserId[userId] ?? null,
        totalSolved: totals.total_solved ?? 0,
        exceptionRowsForUser: exceptionByUser[userId] || [],
        dateStr: targetDate,
      });
      written++;
    } catch (error) {
      errors.push({ userId, message: error.message });
    }
  }
  return { date: targetDate, written, failed: errors.length, errors: errors.slice(0, 10) };
};

router.post("/snapshot-daily", async (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const dateStr = req.query?.date || req.body?.date || getISTDateString();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    }
    const result = await runSnapshotPass(dateStr);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error("[SNAPSHOT MANUAL] Failed:", error.message);
    return res.status(500).json({ error: error.message });
  }
});

// ============================================================
// EXPORT
// ============================================================

export default router;