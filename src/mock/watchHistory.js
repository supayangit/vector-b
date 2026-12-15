// src/mock/watchHistory.js
// Mock watch history entries for user "userid1" with random video ids 1-3

const watchHistory = [
  {
    userId: "userid1",
    videoId: "1",
    progress: 240,
    duration: 600,
    completed: false,
    watchedAt: new Date().toISOString()
  },
  {
    userId: "userid1",
    videoId: "2",
    progress: 600,
    duration: 600,
    completed: true,
    watchedAt: new Date().toISOString()
  },
  {
    userId: "userid1",
    videoId: "3",
    progress: 120,
    duration: 480,
    completed: false,
    watchedAt: new Date().toISOString()
  },
  {
    userId: "userid1",
    videoId: "2",
    progress: 30,
    duration: 300,
    completed: false,
    watchedAt: new Date().toISOString()
  }
];

export default watchHistory;
