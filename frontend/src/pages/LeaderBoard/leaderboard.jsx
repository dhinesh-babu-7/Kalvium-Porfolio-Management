import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { getLeaderboardData } from "../../api/routes/Public/leaderboard";
import "./leaderboard.css";

const POINTS = {
  easy: 1,
  medium: 1.5,
  hard: 2,
};

const STUDENTS_PER_PAGE = 10;

function LeaderboardSkeleton() {
  return (
    <div className="leaderboard-loading" role="status" aria-label="Loading leaderboard">
      <span className="sr-only">Loading leaderboard</span>
      <div className="leaderboard-skeleton-podium" aria-hidden="true">
        {[0, 1, 2].map((rank) => (
          <div
            className={`leaderboard-skeleton-card ${rank === 1 ? "is-featured" : ""}`}
            key={rank}
          >
            <div className="skeleton leaderboard-skeleton-avatar" />
            <div className="skeleton leaderboard-skeleton-name" />
            <div className="skeleton leaderboard-skeleton-handle" />
            <div className="skeleton leaderboard-skeleton-score" />
            <div className="leaderboard-skeleton-metrics">
              <span className="skeleton" />
              <span className="skeleton" />
              <span className="skeleton" />
            </div>
          </div>
        ))}
      </div>
      <div className="leaderboard-skeleton-list" aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => (
          <div className="leaderboard-skeleton-row" key={index}>
            <div className="leaderboard-skeleton-card-heading">
              <span className="skeleton leaderboard-skeleton-rank" />
              <span className="skeleton leaderboard-skeleton-avatar small" />
              <span className="skeleton leaderboard-skeleton-name" />
            </div>
            <div className="leaderboard-skeleton-metrics">
              {Array.from({ length: 5 }, (_, metricIndex) => (
                <span className="skeleton" key={metricIndex} />
              ))}
            </div>
            <span className="skeleton leaderboard-skeleton-profile-link" />
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================
// HELPER: CLEAN LEETCODE USERNAME
// ============================================================

function cleanUsername(username) {
  if (!username) return "";

  if (username.includes("leetcode.com")) {
    const parts = username.replace(/\/$/, "").split("/");
    return parts[parts.length - 1];
  }

  return username;
}

function LeetCodeProfileLink({ username, className = "" }) {
  const clean = cleanUsername(username).trim();
  if (!clean) return null;

  return (
    <a
      className={`leaderboard-profile-link ${className}`.trim()}
      href={`https://leetcode.com/u/${encodeURIComponent(clean)}/`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => event.stopPropagation()}
    >
      Open LeetCode profile
      <ExternalLink size={14} aria-hidden="true" />
    </a>
  );
}

// ============================================================
// LEADERBOARD COMPONENT
// ============================================================

function Leaderboard() {
  const navigate = useNavigate();

  const [rankings, setRankings] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);

  // ============================================================
  // FETCH LEADERBOARD
  // ============================================================

  useEffect(() => {
    let isMounted = true;

    const fetchLeaderboard = async () => {
      setIsLoading(true);
      setError(null);

      try {
        const leaderboardData = await getLeaderboardData();

        const rows = Array.isArray(leaderboardData)
          ? leaderboardData
          : [];

        const results = rows.map((entry) => {
          const profile = entry?.profiles || {};

          const easySolved = Number(entry?.easy_solved ?? 0);
          const mediumSolved = Number(entry?.medium_solved ?? 0);
          const hardSolved = Number(entry?.hard_solved ?? 0);

          // ============================================================
          // ANTI-CHEAT / MENTOR REVIEW STATUS
          // ============================================================

          const pendingReviewCount = Number(
            entry?.pending_review_count ?? 0
          );

          const isSuspended = entry?.is_suspended === true;

          const isUnderReview =
            isSuspended ||
            entry?.is_under_review === true ||
            pendingReviewCount > 0;

          // ============================================================
          // AVATAR
          // ============================================================

          const studentName =
            profile?.name ||
            entry?.leetcode_username ||
            "Student";

          const avatar =
            profile?.avatar_url &&
            profile.avatar_url.trim() !== ""
              ? profile.avatar_url
              : `https://ui-avatars.com/api/?name=${encodeURIComponent(
                  studentName
                )}&background=ffdddd&color=d71920&size=256`;

          // ============================================================
          // TOTAL SOLVED
          // ============================================================

          const totalSolved =
            entry?.total_solved != null
              ? Number(entry.total_solved)
              : easySolved + mediumSolved + hardSolved;

          // ============================================================
          // SCORE
          // ============================================================

          const score = Number(entry?.score ?? 0);

          return {
            user_id:
              entry?.user_id ||
              entry?.profile_id ||
              entry?.id ||
              null,

            name: studentName,

            username: entry?.leetcode_username || "",

            avatar,

            easySolved,
            mediumSolved,
            hardSolved,

            total: totalSolved,

            score,

            ranking: entry?.ranking ?? null,

            pendingReviewCount,

            isSuspended,

            isUnderReview,
          };
        });

        if (!isMounted) return;

        // ============================================================
        // SORT
        // ============================================================

        const sorted = results.sort((a, b) => {
          // Students without review first
          if (a.isUnderReview !== b.isUnderReview) {
            return a.isUnderReview ? 1 : -1;
          }

          // Higher score first
          if (b.score !== a.score) {
            return b.score - a.score;
          }

          // If score is same, higher total solved first
          if (b.total !== a.total) {
            return b.total - a.total;
          }

          // If still same, use LeetCode ranking
          if (
            a.ranking != null &&
            b.ranking != null &&
            a.ranking !== b.ranking
          ) {
            return a.ranking - b.ranking;
          }

          return 0;
        });

        setRankings(sorted);

        // Reset pagination whenever leaderboard refreshes
        setCurrentPage(1);
      } catch (err) {
        console.error("Error fetching leaderboard:", err);

        if (isMounted) {
          setError(
            "Couldn't load the leaderboard. Please try again."
          );
        }
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    };

    fetchLeaderboard();

    return () => {
      isMounted = false;
    };
  }, []);

  // ============================================================
  // PODIUM
  // ============================================================

  const topThree = rankings.slice(0, 3);

  // ============================================================
  // PAGINATION
  // ============================================================

  // Students after top 3
  const allRemainingStudents = rankings.slice(3);

  const totalPages = Math.ceil(
    allRemainingStudents.length / STUDENTS_PER_PAGE
  );

  const startIndex =
    (currentPage - 1) * STUDENTS_PER_PAGE;

  const remainingStudents = allRemainingStudents.slice(
    startIndex,
    startIndex + STUDENTS_PER_PAGE
  );

  // ============================================================
  // AVATAR
  // ============================================================

  const getAvatar = (student) => {
    if (student?.avatar) {
      return student.avatar;
    }

    return `https://ui-avatars.com/api/?name=${encodeURIComponent(
      student?.name || "Student"
    )}&background=ffdddd&color=d71920&size=256`;
  };

  // ============================================================
  // STUDENT CLICK
  // ============================================================

  const handleStudentClick = (student) => {
    if (student?.user_id) {
      navigate(`/portfolio/${student.user_id}`);
    }
  };

  // ============================================================
  // PAGINATION HANDLERS
  // ============================================================

  const goToPreviousPage = () => {
    setCurrentPage((prev) => Math.max(prev - 1, 1));
  };

  const goToNextPage = () => {
    setCurrentPage((prev) =>
      Math.min(prev + 1, totalPages)
    );
  };

  const goToPage = (page) => {
    setCurrentPage(page);
  };

  // ============================================================
  // RENDER
  // ============================================================

  return (
    <div className="leaderboard-page">
      {/* ============================================================
          PAGE HEADER
      ============================================================ */}

      <div className="leaderboard-title">
        <div className="title-header-row">
          <h1>Leaderboard</h1>
        </div>

        <p>
          Earn points for every problem you solve and climb the ranks.
          Your position is based on your <strong>total score</strong>.
        </p>

        {/* POINTS LEGEND */}

        <div className="points-legend">
          <span className="point-badge easy">
            Easy: {POINTS.easy} pt
          </span>

          <span className="point-badge medium">
            Medium: {POINTS.medium} pts
          </span>

          <span className="point-badge hard">
            Hard: {POINTS.hard} pts
          </span>
        </div>
      </div>

      {/* ============================================================
          ERROR
      ============================================================ */}

      {error && (
        <div className="leaderboard-error">
          {error}
        </div>
      )}

      {/* ============================================================
          LOADING / EMPTY / CONTENT
      ============================================================ */}

      {isLoading ? (
        <LeaderboardSkeleton />
      ) : rankings.length === 0 ? (
        <div className="leaderboard-empty">
          No students with a LeetCode profile yet.
        </div>
      ) : (
        <>
          {/* ========================================================
              TOP 3 PODIUM
          ======================================================== */}

          {topThree.length > 0 && (
            <div className="podium">
              {/* ======================================================
                  SECOND PLACE
              ====================================================== */}

              {topThree[1] && (
                <div
                  className="podium-card second-place"
                  onClick={() =>
                    handleStudentClick(topThree[1])
                  }
                >
                  <img
                    src={getAvatar(topThree[1])}
                    alt={topThree[1].name}
                    className="podium-avatar"
                  />

                  <h2>{topThree[1].name}</h2>

                  <p className="podium-username">
                    @{cleanUsername(topThree[1].username)}
                  </p>

                  <LeetCodeProfileLink
                    username={topThree[1].username}
                    className="podium-profile-link"
                  />

                  <div className="podium-points-badge">
                    <strong>
                      {topThree[1].score}
                    </strong>{" "}
                    pts
                  </div>

                  {topThree[1].pendingReviewCount > 0 && (
                    <div
                      className="pending-badge"
                      title="Pending mentor review"
                    >
                      ⏳ {topThree[1].pendingReviewCount}{" "}
                      in Review
                    </div>
                  )}

                  <div className="problem-stats">
                    <div>
                      <strong className="easy-text">
                        {topThree[1].easySolved}
                      </strong>
                      <span>Easy</span>
                    </div>

                    <div>
                      <strong className="medium-text">
                        {topThree[1].mediumSolved}
                      </strong>
                      <span>Medium</span>
                    </div>

                    <div>
                      <strong className="hard-text">
                        {topThree[1].hardSolved}
                      </strong>
                      <span>Hard</span>
                    </div>
                  </div>

                  <div className="podium-rank">
                    2
                  </div>
                </div>
              )}

              {/* ======================================================
                  FIRST PLACE
              ====================================================== */}

              {topThree[0] && (
                <div
                  className="podium-card first-place"
                  onClick={() =>
                    handleStudentClick(topThree[0])
                  }
                >
                  <img
                    src={getAvatar(topThree[0])}
                    alt={topThree[0].name}
                    className="podium-avatar"
                  />

                  <h2>{topThree[0].name}</h2>

                  <p className="podium-username">
                    @{cleanUsername(topThree[0].username)}
                  </p>

                  <LeetCodeProfileLink
                    username={topThree[0].username}
                    className="podium-profile-link"
                  />

                  <div className="podium-points-badge highlight">
                    <strong>
                      {topThree[0].score}
                    </strong>{" "}
                    pts
                  </div>

                  {topThree[0].pendingReviewCount > 0 && (
                    <div
                      className="pending-badge"
                      title="Pending mentor review"
                    >
                      ⏳ {topThree[0].pendingReviewCount}{" "}
                      in Review
                    </div>
                  )}

                  <div className="problem-stats">
                    <div>
                      <strong className="easy-text">
                        {topThree[0].easySolved}
                      </strong>
                      <span>Easy</span>
                    </div>

                    <div>
                      <strong className="medium-text">
                        {topThree[0].mediumSolved}
                      </strong>
                      <span>Medium</span>
                    </div>

                    <div>
                      <strong className="hard-text">
                        {topThree[0].hardSolved}
                      </strong>
                      <span>Hard</span>
                    </div>
                  </div>

                  <div className="podium-rank first-rank">
                    1
                  </div>
                </div>
              )}

              {/* ======================================================
                  THIRD PLACE
              ====================================================== */}

              {topThree[2] && (
                <div
                  className="podium-card third-place"
                  onClick={() =>
                    handleStudentClick(topThree[2])
                  }
                >
                  <img
                    src={getAvatar(topThree[2])}
                    alt={topThree[2].name}
                    className="podium-avatar"
                  />

                  <h2>{topThree[2].name}</h2>

                  <p className="podium-username">
                    @{cleanUsername(topThree[2].username)}
                  </p>

                  <LeetCodeProfileLink
                    username={topThree[2].username}
                    className="podium-profile-link"
                  />

                  <div className="podium-points-badge">
                    <strong>
                      {topThree[2].score}
                    </strong>{" "}
                    pts
                  </div>

                  {topThree[2].pendingReviewCount > 0 && (
                    <div
                      className="pending-badge"
                      title="Pending mentor review"
                    >
                      ⏳ {topThree[2].pendingReviewCount}{" "}
                      in Review
                    </div>
                  )}

                  <div className="problem-stats">
                    <div>
                      <strong className="easy-text">
                        {topThree[2].easySolved}
                      </strong>
                      <span>Easy</span>
                    </div>

                    <div>
                      <strong className="medium-text">
                        {topThree[2].mediumSolved}
                      </strong>
                      <span>Medium</span>
                    </div>

                    <div>
                      <strong className="hard-text">
                        {topThree[2].hardSolved}
                      </strong>
                      <span>Hard</span>
                    </div>
                  </div>

                  <div className="podium-rank">
                    3
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ========================================================
              REMAINING STUDENTS
          ======================================================== */}

          {remainingStudents.length > 0 && (
            <div className="leaderboard-table leaderboard-card-grid">
              {remainingStudents.map((student, index) => {
                const rank = startIndex + index + 4;

                return (
                  <div
                    className="leaderboard-grid-card"
                    key={
                      student.user_id ||
                      student.username ||
                      index
                    }
                    onClick={() =>
                      handleStudentClick(student)
                    }
                    onKeyDown={(event) => {
                      if (event.target.closest("a")) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        handleStudentClick(student);
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-label={`View ${student.name}'s portfolio`}
                  >
                    <div className="leaderboard-grid-card-heading">
                      <div className="leaderboard-grid-rank">
                        #{rank}
                      </div>
                      <div className="table-student">
                        <img
                          src={getAvatar(student)}
                          alt=""
                        />

                        <div className="leaderboard-grid-student-copy">
                          <strong>{student.name}</strong>
                          <span>
                            @{cleanUsername(student.username)}
                          </span>
                        </div>

                        {student.pendingReviewCount > 0 && (
                          <span
                            className="table-pending-pill"
                            title="Solves under mentor evaluation"
                          >
                            ⏳ {student.pendingReviewCount} review
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="leaderboard-grid-metrics">
                      <div className="leaderboard-grid-metric">
                        <span>Easy</span>
                        <strong className="easy-number">{student.easySolved}</strong>
                      </div>
                      <div className="leaderboard-grid-metric">
                        <span>Medium</span>
                        <strong className="medium-number">{student.mediumSolved}</strong>
                      </div>
                      <div className="leaderboard-grid-metric">
                        <span>Hard</span>
                        <strong className="hard-number">{student.hardSolved}</strong>
                      </div>
                      <div className="leaderboard-grid-metric">
                        <span>Total</span>
                        <strong className="total-number">{student.total}</strong>
                      </div>
                      <div className="leaderboard-grid-metric">
                        <span>Points</span>
                        <strong className="points-number">{student.score}</strong>
                      </div>
                    </div>
                    <LeetCodeProfileLink username={student.username} />
                  </div>
                );
              })}
            </div>
          )}

          {/* ========================================================
              PAGINATION
          ======================================================== */}

          {totalPages > 1 && (
            <div className="leaderboard-pagination">
              {/* PREVIOUS */}

              <button
                className="pagination-button"
                disabled={currentPage === 1}
                onClick={goToPreviousPage}
              >
                ← Previous
              </button>

              {/* PAGE NUMBERS */}

              <div className="pagination-pages">
                {Array.from(
                  { length: totalPages },
                  (_, index) => index + 1
                ).map((page) => (
                  <button
                    key={page}
                    className={`pagination-number ${
                      currentPage === page
                        ? "active"
                        : ""
                    }`}
                    onClick={() =>
                      goToPage(page)
                    }
                  >
                    {page}
                  </button>
                ))}
              </div>

              {/* NEXT */}

              <button
                className="pagination-button"
                disabled={
                  currentPage === totalPages
                }
                onClick={goToNextPage}
              >
                Next →
              </button>
            </div>
          )}

          {/* ========================================================
              PAGE INFO
          ======================================================== */}

          {totalPages > 1 && (
            <div className="pagination-info">
              Page {currentPage} of {totalPages}
              {" • "}
              Showing {remainingStudents.length} students
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default Leaderboard;