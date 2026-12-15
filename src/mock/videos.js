const mockVideos = [
    {
        id: "1",
        title: "The Ultimate Guide to Web Development in 2024",
        slug: "the-ultimate-guide-to-web-development-in-2024",
        description: "In this comprehensive guide, I cover everything you need to know about modern web development including React, Next.js, and full-stack development.",
        thumbnail: "https://images.unsplash.com/photo-1498050108023-c5249f4df085?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
        category: {
            categoryId: "cat3",
            slug: "technology",
            name: "Technology"
        },
        views: 245000,
        likes: 18400,
        comments: 5,
        creator: {
            id: "user1",
            name: "Tech Creator",
            avatar: "https://i.pravatar.cc/40?img=1"
        }
    },
    {
        id: "2",
        title: "Gaming Setup Tour - $5000 Streaming Rig",
        slug: "gaming-setup-tour-5000-streaming-rig",
        description: "Welcome to my streaming setup tour! I show you all the equipment I use for gaming and streaming.",
        thumbnail: "https://images.unsplash.com/photo-1542751371-adc38448a05e?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
        category: {
            categoryId: "cat2",
            slug: "gaming",
            name: "Gaming"
        },
        views: 182000,
        likes: 12300,
        saves: 94,
        comments: 5,
        creator: {
            id: "user2",
            name: "Gaming Pro",
            avatar: "https://i.pravatar.cc/40?img=2"
        }
    },
    {
        id: "3",
        title: "Traveling to Japan: Tokyo Edition",
        slug: "traveling-to-japan-tokyo-edition",
        description: "Join me on an amazing journey through Tokyo as I explore the culture, food, and technology of Japan.",
        thumbnail: "https://images.unsplash.com/photo-1503899036084-c55cdd92da26?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
        category: {
            categoryId: "cat10",
            slug: "travel",
            name: "Travel"
        },
        views: 95400,
        likes: 7800,
        comments: 5,
        creator: {
            id: "user3",
            name: "World Traveler",
            avatar: "https://i.pravatar.cc/40?img=3"
        }
    },
    {
        id: "4",
        title: "Music Production Masterclass",
        slug: "music-production-masterclass",
        description: "Learn how to produce professional music tracks from scratch using modern DAWs and production techniques.",
        thumbnail: "https://images.unsplash.com/photo-1511379938547-c1f69419868d?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4",
        category: {
            categoryId: "cat1",
            slug: "music",
            name: "Music"
        },
        views: 64200,
        likes: 4900,
        saves: 47,
        comments: 5,
        creator: {
            id: "user4",
            name: "Music Producer",
            avatar: "https://i.pravatar.cc/40?img=4"
        }
    },
    {
        id: "5",
        title: "Machine Learning for Beginners",
        slug: "machine-learning-for-beginners",
        description: "An introduction to machine learning concepts explained in a simple and understandable way.",
        thumbnail: "https://images.unsplash.com/photo-1485827404703-89b55fcc595e?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerFun.mp4",
        category: {
            categoryId: "cat3",
            slug: "technology",
            name: "Technology"
        },
        views: 310000,
        likes: 24100,
        comments: 5,
        creator: {
            id: "user5",
            name: "AI Expert",
            avatar: "https://i.pravatar.cc/40?img=5"
        }
    },
    {
        id: "6",
        title: "Daily Vlog: A Day in My Life",
        slug: "daily-vlog-a-day-in-my-life",
        description: "Come along as I document my daily life and share my experiences with you.",
        thumbnail: "https://images.unsplash.com/photo-1521737604893-d14cc237f11d?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoylikes.mp4",
        category: {
            categoryId: "cat8",
            slug: "vlog",
            name: "Vlog"
        },
        views: 45000,
        likes: 3200,
        isFeatured: true,
        featuredRank: 1,
        creator: {
            id: "user6",
            name: "Lifestyle Vlogger",
            avatar: "https://i.pravatar.cc/40?img=6"
        }
    },
    {
        id: "7",
        title: "Fitness Transformation Journey",
        slug: "fitness-transformation-journey",
        description: "Follow my fitness journey as I transform my body over the course of 90 days.",
        thumbnail: "https://images.unsplash.com/photo-1517836357463-d25dfeac3438?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerMeltdowns.mp4",
        category: {
            categoryId: "cat6",
            slug: "sports",
            name: "Sports"
        },
        views: 128000,
        likes: 10500,
        saves: 62,
        isFeatured: true,
        featuredRank: 2,
        creator: {
            id: "user7",
            name: "Fitness Coach",
            avatar: "https://i.pravatar.cc/40?img=7"
        }
    },
    {
        id: "8",
        title: "React Hooks Deep Dive",
        slug: "react-hooks-deep-dive",
        description: "Deep dive into React Hooks and learn how to use them effectively in your applications.",
        thumbnail: "https://images.unsplash.com/photo-1555066931-4365d14bab8c?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
        category: {
            categoryId: "cat3",
            slug: "technology",
            name: "Technology"
        },
        views: 215000,
        likes: 19800,
        isFeatured: true,
        featuredRank: 3,
        creator: {
            id: "user8",
            name: "Code Master",
            avatar: "https://i.pravatar.cc/40?img=8"
        }
    },
    {
        id: "9",
        title: "Photography Tips & Tricks",
        slug: "photography-tips-tricks",
        description: "Professional photography tips and techniques to improve your photography skills.",
        thumbnail: "https://images.unsplash.com/photo-1492691527719-9d1e07e534b4?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/SubaruOutbackSeeTheWorld.mp4",
        category: {
            categoryId: "cat4",
            slug: "creative",
            name: "Creative"
        },
        views: 87000,
        likes: 6400,
        isFeatured: true,
        featuredRank: 4,
        creator: {
            id: "user9",
            name: "Photo Artist",
            avatar: "https://i.pravatar.cc/40?img=1"
        }
    },
    {
        id: "10",
        title: "Cooking Like a Professional Chef",
        slug: "cooking-like-a-professional-chef",
        description: "Learn how to cook professional-quality meals in your home kitchen.",
        thumbnail: "https://images.unsplash.com/photo-1556910103-1c02745aae4d?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
        category: {
            categoryId: "cat9",
            slug: "lifestyle",
            name: "Lifestyle"
        },
        views: 142000,
        likes: 11200,
        isFeatured: true,
        featuredRank: 5,
        creator: {
            id: "user10",
            name: "Culinary Expert",
            avatar: "https://i.pravatar.cc/40?img=2"
        }
    },
    {
        id: "11",
        title: "DIY Home Improvement Projects",
        description: "I show you how to tackle various home improvement projects yourself.",
        thumbnail: "https://images.unsplash.com/photo-1505693416388-ac5ce068fe85?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/WeAreGoingOnBullrun.mp4",
        category: "Lifestyle",
        views: 53000,
        likes: 4100,
        creator: {
            id: "user11",
            name: "DIY Enthusiast",
            avatar: "https://i.pravatar.cc/40?img=3"
        }
    },
    {
        id: "12",
        title: "Cryptocurrency Explained Simply",
        description: "Understanding cryptocurrency and blockchain technology from the basics.",
        thumbnail: "https://images.unsplash.com/photo-1518546305927-5a555bb7020d?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/WhatCarCanYouGetForAGrand.mp4",
        category: "Technology",
        views: 198000,
        likes: 15600,
        saves: 81,
        creator: {
            id: "user12",
            name: "Crypto Analyst",
            avatar: "https://i.pravatar.cc/40?img=4"
        }
    },

    {
        id: "13",
        title: "Building a Full Stack App with Next.js",
        description: "Learn how to build a production-ready full stack application using Next.js, databases, authentication, and modern deployment techniques.",
        thumbnail: "https://images.unsplash.com/photo-1555066931-4365d14bab8c?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
        category: "Technology",
        views: 176000,
        likes: 14200,
        isFeatured: true,
        featuredRank: 6,
        creator: {
            id: "user13",
            name: "Full Stack Dev",
            avatar: "https://i.pravatar.cc/40?img=13"
        }
    },
    {
        id: "14",
        title: "Street Food Around the World",
        description: "Exploring amazing street foods, local markets, and hidden culinary gems from different countries.",
        thumbnail: "https://images.unsplash.com/photo-1504674900247-0877df9cc836?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
        category: "Travel",
        views: 89000,
        likes: 7200,
        creator: {
            id: "user14",
            name: "Food Explorer",
            avatar: "https://i.pravatar.cc/40?img=14"
        }
    },
    {
        id: "15",
        title: "Beginner Guitar Lessons",
        description: "Learn basic guitar chords, techniques, and your first songs with easy step-by-step lessons.",
        thumbnail: "https://images.unsplash.com/photo-1524368535928-5b5e00ddc76b?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
        category: "Music",
        views: 76000,
        likes: 5600,
        creator: {
            id: "user15",
            name: "Guitar Teacher",
            avatar: "https://i.pravatar.cc/40?img=15"
        }
    },
    {
        id: "16",
        title: "AI Tools That Will Change Your Workflow",
        description: "A practical overview of powerful AI tools for productivity, creativity, and automation.",
        thumbnail: "https://images.unsplash.com/photo-1677442136019-21780ecad995?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
        category: "Technology",
        views: 285000,
        likes: 22300,
        creator: {
            id: "user16",
            name: "AI Daily",
            avatar: "https://i.pravatar.cc/40?img=16"
        }
    },
    {
        id: "17",
        title: "Ultimate Workout Routine at Home",
        description: "A complete home workout program without expensive equipment.",
        thumbnail: "https://images.unsplash.com/photo-1517836357463-d25dfeac3438?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerFun.mp4",
        category: "Sports",
        views: 134000,
        likes: 9800,
        isFeatured: true,
        featuredRank: 7,
        creator: {
            id: "user17",
            name: "Fitness Studio",
            avatar: "https://i.pravatar.cc/40?img=17"
        }
    },
    {
        id: "18",
        title: "Amazing Wildlife Documentary",
        description: "Discover rare animals and beautiful ecosystems around the planet.",
        thumbnail: "https://images.unsplash.com/photo-1500530855697-b586d89ba3ee?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
        category: "Education",
        views: 112000,
        likes: 8700,
        saves: 23,
        creator: {
            id: "user18",
            name: "Nature World",
            avatar: "https://i.pravatar.cc/40?img=18"
        }
    },
    {
        id: "19",
        title: "How I Built My Dream Workspace",
        description: "A complete tour of my minimalist productivity workspace setup.",
        thumbnail: "https://images.unsplash.com/photo-1497215842964-222b430dc094?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/SubaruOutbackSeeTheWorld.mp4",
        category: "Lifestyle",
        views: 67000,
        likes: 5100,
        creator: {
            id: "user19",
            name: "Creative Space",
            avatar: "https://i.pravatar.cc/40?img=19"
        }
    },
    {
        id: "20",
        title: "Advanced JavaScript Concepts",
        description: "Closures, promises, async programming, and advanced JavaScript patterns explained.",
        thumbnail: "https://images.unsplash.com/photo-1516116216624-53e697fedbea?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4",
        category: "Technology",
        views: 205000,
        likes: 16700,
        creator: {
            id: "user20",
            name: "JS Academy",
            avatar: "https://i.pravatar.cc/40?img=20"
        }
    },
    {
        id: "21",
        title: "Gaming Tournament Highlights",
        description: "The best moments, strategies, and plays from this year's biggest gaming tournament.",
        thumbnail: "https://images.unsplash.com/photo-1542751371-adc38448a05e?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/WeAreGoingOnBullrun.mp4",
        category: "Gaming",
        views: 192000,
        likes: 15400,
        creator: {
            id: "user21",
            name: "Gaming Arena",
            avatar: "https://i.pravatar.cc/40?img=21"
        }
    },
    {
        id: "22",
        title: "Digital Art Creation Process",
        description: "Watch the complete process of creating digital artwork from sketch to final result.",
        thumbnail: "https://images.unsplash.com/photo-1561214115-f2f134cc4912?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
        category: "Creative",
        views: 58000,
        likes: 4300,
        creator: {
            id: "user22",
            name: "Digital Artist",
            avatar: "https://i.pravatar.cc/40?img=22"
        }
    },
    {
        id: "23",
        title: "Space and Universe Explained",
        description: "A beginner-friendly journey through galaxies, planets, black holes, and space discoveries.",
        thumbnail: "https://images.unsplash.com/photo-1446776877081-d282a0f896e2?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
        category: "Education",
        views: 243000,
        likes: 19400,
        creator: {
            id: "user23",
            name: "Science Explorer",
            avatar: "https://i.pravatar.cc/40?img=23"
        }
    },
    {
        id: "24",
        title: "Top Destinations to Visit in 2026",
        description: "Beautiful travel destinations that should be on your bucket list.",
        thumbnail: "https://images.unsplash.com/photo-1488646953014-85cb44e25828?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
        category: "Travel",
        views: 99000,
        likes: 8200,
        isFeatured: true,
        featuredRank: 8,
        creator: {
            id: "user24",
            name: "Travel Guide",
            avatar: "https://i.pravatar.cc/40?img=24"
        }
    },

    {
    id: "25",
    title: "Mastering React Performance Optimization",
    description: "Learn how to optimize React applications using memoization, lazy loading, code splitting, and performance best practices.",
    thumbnail: "https://images.unsplash.com/photo-1633356122544-f134324a6cee?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerFun.mp4",
    category: "Technology",
    views: 167000,
    likes: 13200,
    creator: {
        id: "user25",
        name: "React Engineer",
        avatar: "https://i.pravatar.cc/40?img=25"
    }
},
{
    id: "26",
    title: "Building a Gaming PC From Scratch",
    description: "Complete beginner guide to selecting components and building a powerful gaming computer.",
    thumbnail: "https://images.unsplash.com/photo-1593640408182-31c70c8268f5?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
    category: "Gaming",
    views: 221000,
    likes: 17600,
    isFeatured: true,
    featuredRank: 9,
    creator: {
        id: "user26",
        name: "PC Builder",
        avatar: "https://i.pravatar.cc/40?img=26"
    }
},
{
    id: "27",
    title: "Photography Cinematic Techniques",
    description: "Learn professional camera techniques, lighting setups, and cinematic shooting methods.",
    thumbnail: "https://images.unsplash.com/photo-1452780212940-6f5c0d14d848?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
    category: "Creative",
    views: 83000,
    likes: 6900,
    creator: {
        id: "user27",
        name: "Cinema Creator",
        avatar: "https://i.pravatar.cc/40?img=27"
    }
},
{
    id: "28",
    title: "Learning Japanese From Zero",
    description: "A beginner friendly Japanese learning journey covering Hiragana, vocabulary, and daily conversations.",
    thumbnail: "https://images.unsplash.com/photo-1528360983277-13d401cdc186?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
    category: "Education",
    views: 74000,
    likes: 5800,
    creator: {
        id: "user28",
        name: "Language Mentor",
        avatar: "https://i.pravatar.cc/40?img=28"
    }
},
{
    id: "29",
    title: "Amazing Football Moments",
    description: "A collection of unforgettable football moments, goals, and legendary performances.",
    thumbnail: "https://images.unsplash.com/photo-1521737604893-d14cc237f11d?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
    category: "Sports",
    views: 356000,
    likes: 28100,
    creator: {
        id: "user29",
        name: "Sports Central",
        avatar: "https://i.pravatar.cc/40?img=29"
    }
},
{
    id: "30",
    title: "The Future of Artificial Intelligence",
    description: "Exploring how AI will transform industries, creativity, and everyday life.",
    thumbnail: "https://images.unsplash.com/photo-1677442136019-21780ecad995?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
    category: "Technology",
    views: 420000,
    likes: 35200,
    isFeatured: true,
    featuredRank: 10,
    creator: {
        id: "user30",
        name: "Future Tech",
        avatar: "https://i.pravatar.cc/40?img=30"
    }
},
{
    id: "31",
    title: "Minimalist Room Makeover",
    description: "Transforming a small room into a beautiful minimalist living space.",
    thumbnail: "https://images.unsplash.com/photo-1616486338812-3dadae4b4ace?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4",
    category: "Lifestyle",
    views: 92000,
    likes: 7600,
    creator: {
        id: "user31",
        name: "Home Design",
        avatar: "https://i.pravatar.cc/40?img=31"
    }
},
{
    id: "32",
    title: "Cooking Traditional Asian Recipes",
    description: "Learn authentic Asian recipes with simple ingredients and professional techniques.",
    thumbnail: "https://images.unsplash.com/photo-1556911220-e15b29be8c8f?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/WeAreGoingOnBullrun.mp4",
    category: "Lifestyle",
    views: 114000,
    likes: 9400,
    creator: {
        id: "user32",
        name: "Kitchen Stories",
        avatar: "https://i.pravatar.cc/40?img=32"
    }
},
{
    id: "33",
    title: "Drone Photography Adventure",
    description: "Exploring breathtaking landscapes using aerial drone photography.",
    thumbnail: "https://images.unsplash.com/photo-1473968512647-3e447244af8f?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/SubaruOutbackSeeTheWorld.mp4",
    category: "Travel",
    views: 135000,
    likes: 10800,
    creator: {
        id: "user33",
        name: "Drone Explorer",
        avatar: "https://i.pravatar.cc/40?img=33"
    }
},
{
    id: "34",
    title: "Complete Node.js Backend Tutorial",
    description: "Build APIs, authentication systems, and scalable backend services using Node.js and Express.",
    thumbnail: "https://images.unsplash.com/photo-1627398242454-45a1465c2479?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
    category: "Technology",
    views: 268000,
    likes: 21900,
    creator: {
        id: "user34",
        name: "Backend Master",
        avatar: "https://i.pravatar.cc/40?img=34"
    }
},
{
    id: "35",
    title: "Live Streaming Setup Guide",
    description: "Everything you need to create a professional streaming setup for gaming and content creation.",
    thumbnail: "https://images.unsplash.com/photo-1598550476439-6847785fcea6?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
    category: "Gaming",
    views: 143000,
    likes: 11600,
    creator: {
        id: "user35",
        name: "Streamer Hub",
        avatar: "https://i.pravatar.cc/40?img=35"
    }
},
{
    id: "36",
    title: "Ocean Exploration Documentary",
    description: "Dive deep into the oceans and discover mysterious underwater worlds.",
    thumbnail: "https://images.unsplash.com/photo-1544551763-46a013bb70d5?w=400&h=225&fit=crop",
    videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
    category: "Education",
    views: 198000,
    likes: 15400,
    isFeatured: true,
    featuredRank: 11,
    creator: {
        id: "user36",
        name: "Discovery Channel",
        avatar: "https://i.pravatar.cc/40?img=36"
    }
},

    {
        id: "37",
        title: "Building a Full Stack App with Next.js",
        description: "A complete walkthrough of creating a production-ready full stack application using Next.js, databases, authentication, and modern deployment techniques.",
        thumbnail: "https://images.unsplash.com/photo-1555066931-4365d14bab8c?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
        category: "Technology",
        views: 278000,
        likes: 22100,
        isFeatured: true,
        featuredRank: 36,
        creator: {
            id: "user37",
            name: "Full Stack Academy",
            avatar: "https://i.pravatar.cc/40?img=37"
        }
    },
    {
        id: "38",
        title: "Ultimate Street Food Tour Around Asia",
        description: "Exploring the best street foods, hidden restaurants, and local flavors from different Asian cities.",
        thumbnail: "https://images.unsplash.com/photo-1504674900247-0877df9cc836?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
        category: "Travel",
        views: 356000,
        likes: 29400,
        isFeatured: true,
        featuredRank: 37,
        creator: {
            id: "user38",
            name: "Food Explorer",
            avatar: "https://i.pravatar.cc/40?img=38"
        }
    },
    {
        id: "39",
        title: "Beginner Guitar Lessons: First 10 Chords",
        description: "Learn the essential guitar chords and techniques every beginner musician should know.",
        thumbnail: "https://images.unsplash.com/photo-1524368535928-5b5e00ddc76b?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
        category: "Music",
        views: 143000,
        likes: 11800,
        isFeatured: true,
        featuredRank: 38,
        creator: {
            id: "user39",
            name: "Guitar Studio",
            avatar: "https://i.pravatar.cc/40?img=39"
        }
    },
    {
        id: "40",
        title: "AI Tools That Will Change Your Workflow",
        description: "Discover powerful artificial intelligence tools that can improve productivity, creativity, and automation.",
        thumbnail: "https://images.unsplash.com/photo-1677442136019-21780ecad995?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
        category: "Technology",
        views: 512000,
        likes: 43700,
        isFeatured: true,
        featuredRank: 39,
        creator: {
            id: "user40",
            name: "AI Research Lab",
            avatar: "https://i.pravatar.cc/40?img=40"
        }
    },
    {
        id: "41",
        title: "Extreme Mountain Adventure Documentary",
        description: "A breathtaking journey through mountains, forests, and untouched landscapes around the world.",
        thumbnail: "https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/SubaruOutbackSeeTheWorld.mp4",
        category: "Travel",
        views: 421000,
        likes: 35600,
        isFeatured: true,
        featuredRank: 40,
        creator: {
            id: "user41",
            name: "Adventure Films",
            avatar: "https://i.pravatar.cc/40?img=41"
        }
    },
    {
        id: "42",
        title: "How I Built My Home Office Setup",
        description: "A complete tour of my minimalist productivity-focused home office setup.",
        thumbnail: "https://images.unsplash.com/photo-1497366811353-6870744d04b2?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerFun.mp4",
        category: "Lifestyle",
        views: 87000,
        likes: 6200,
        creator: {
            id: "user42",
            name: "Workspace Creator",
            avatar: "https://i.pravatar.cc/40?img=42"
        }
    },
    {
        id: "43",
        title: "Professional Video Editing Tutorial",
        description: "Learn advanced video editing techniques, transitions, color grading, and cinematic effects.",
        thumbnail: "https://images.unsplash.com/photo-1574717024653-61fd2cf4d44d?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4",
        category: "Creative",
        views: 192000,
        likes: 15600,
        creator: {
            id: "user43",
            name: "Creative Studio",
            avatar: "https://i.pravatar.cc/40?img=43"
        }
    },
    {
        id: "44",
        title: "Science Explained: Black Holes",
        description: "Understanding black holes, space-time, and the mysteries of the universe in simple terms.",
        thumbnail: "https://images.unsplash.com/photo-1444703686981-a3abbc4d4fe3?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
        category: "Education",
        views: 267000,
        likes: 21300,
        creator: {
            id: "user44",
            name: "Science World",
            avatar: "https://i.pravatar.cc/40?img=44"
        }
    },
    {
        id: "45",
        title: "Competitive Gaming Championship Highlights",
        description: "The most exciting moments from a professional esports tournament.",
        thumbnail: "https://images.unsplash.com/photo-1542751371-adc38448a05e?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Movie.mp4",
        category: "Gaming",
        views: 389000,
        likes: 32500,
        creator: {
            id: "user45",
            name: "Esports Arena",
            avatar: "https://i.pravatar.cc/40?img=45"
        }
    },
    {
        id: "46",
        title: "Morning Routine For Better Productivity",
        description: "A realistic morning routine focused on health, focus, and personal growth.",
        thumbnail: "https://images.unsplash.com/photo-1506126613408-eca07ce68773?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/WeAreGoingOnBullrun.mp4",
        category: "Lifestyle",
        views: 76000,
        likes: 5400,
        creator: {
            id: "user46",
            name: "Daily Growth",
            avatar: "https://i.pravatar.cc/40?img=46"
        }
    },
    {
        id: "47",
        title: "Modern Football Training Techniques",
        description: "Professional football drills and training methods used by athletes.",
        thumbnail: "https://images.unsplash.com/photo-1579952363873-27f3bade9f55?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyrides.mp4",
        category: "Sports",
        views: 154000,
        likes: 12700,
        creator: {
            id: "user47",
            name: "Sports Academy",
            avatar: "https://i.pravatar.cc/40?img=47"
        }
    },
    {
        id: "48",
        title: "Movie Review: Best Films Of The Year",
        description: "A detailed review and analysis of the year's most popular movies.",
        thumbnail: "https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
        category: "Entertainment",
        views: 205000,
        likes: 17200,
        creator: {
            id: "user48",
            name: "Cinema Review",
            avatar: "https://i.pravatar.cc/40?img=48"
        }
    },


    {
        id: "49",
        title: "Mastering React Performance Optimization",
        description: "Learn advanced React optimization techniques including memoization, lazy loading, rendering strategies, and performance debugging.",
        thumbnail: "https://images.unsplash.com/photo-1633356122544-f134324a6cee?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
        category: "Technology",
        views: 342000,
        likes: 28900,
        isFeatured: true,
        featuredRank: 41,
        creator: {
            id: "user49",
            name: "Frontend Masters",
            avatar: "https://i.pravatar.cc/40?img=49"
        }
    },
    {
        id: "50",
        title: "Hidden Beaches Around The World",
        description: "Discover beautiful hidden beaches and breathtaking coastal locations away from crowded tourist areas.",
        thumbnail: "https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
        category: "Travel",
        views: 487000,
        likes: 39100,
        isFeatured: true,
        featuredRank: 42,
        creator: {
            id: "user50",
            name: "Travel Explorer",
            avatar: "https://i.pravatar.cc/40?img=50"
        }
    },
    {
        id: "51",
        title: "Piano Covers That Went Viral",
        description: "A collection of beautiful piano performances and arrangements of popular songs.",
        thumbnail: "https://images.unsplash.com/photo-1520523839897-bd0b52f945a0?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
        category: "Music",
        views: 231000,
        likes: 19600,
        isFeatured: true,
        featuredRank: 43,
        creator: {
            id: "user51",
            name: "Piano Studio",
            avatar: "https://i.pravatar.cc/40?img=51"
        }
    },
    {
        id: "52",
        title: "The Future of Artificial Intelligence",
        description: "Exploring upcoming AI technologies and how artificial intelligence will transform industries.",
        thumbnail: "https://images.unsplash.com/photo-1485827404703-89b55fcc595e?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
        category: "Technology",
        views: 620000,
        likes: 52100,
        isFeatured: true,
        featuredRank: 44,
        creator: {
            id: "user52",
            name: "Future Tech",
            avatar: "https://i.pravatar.cc/40?img=52"
        }
    },
    {
        id: "53",
        title: "Extreme Sports Compilation",
        description: "The most incredible extreme sports moments from around the world.",
        thumbnail: "https://images.unsplash.com/photo-1530549387789-4c1017266635?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerFun.mp4",
        category: "Sports",
        views: 399000,
        likes: 34400,
        isFeatured: true,
        featuredRank: 45,
        creator: {
            id: "user53",
            name: "Action Sports",
            avatar: "https://i.pravatar.cc/40?img=53"
        }
    },
    {
        id: "54",
        title: "Beginner Photography Camera Guide",
        description: "Everything beginners need to know before buying their first camera and lenses.",
        thumbnail: "https://images.unsplash.com/photo-1452780212940-6f5c0d14d848?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4",
        category: "Creative",
        views: 98000,
        likes: 8100,
        creator: {
            id: "user54",
            name: "Photo Academy",
            avatar: "https://i.pravatar.cc/40?img=54"
        }
    },
    {
        id: "55",
        title: "Learning Japanese From Zero",
        description: "A beginner-friendly guide to learning Japanese language, writing systems, and daily conversation.",
        thumbnail: "https://images.unsplash.com/photo-1528360983277-13d401cdc186?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
        category: "Education",
        views: 175000,
        likes: 14200,
        creator: {
            id: "user55",
            name: "Language Hub",
            avatar: "https://i.pravatar.cc/40?img=55"
        }
    },
    {
        id: "56",
        title: "Ultimate Gaming PC Build Guide",
        description: "Building a powerful gaming computer with modern hardware components.",
        thumbnail: "https://images.unsplash.com/photo-1593640408182-31c70c8268f5?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
        category: "Gaming",
        views: 285000,
        likes: 22700,
        creator: {
            id: "user56",
            name: "PC Builder",
            avatar: "https://i.pravatar.cc/40?img=56"
        }
    },
    {
        id: "57",
        title: "Healthy Meal Prep For A Week",
        description: "Easy healthy recipes and meal preparation ideas for busy people.",
        thumbnail: "https://images.unsplash.com/photo-1498837167922-ddd27525d352?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Movie.mp4",
        category: "Lifestyle",
        views: 112000,
        likes: 9200,
        creator: {
            id: "user57",
            name: "Healthy Kitchen",
            avatar: "https://i.pravatar.cc/40?img=57"
        }
    },
    {
        id: "58",
        title: "Space Exploration Explained",
        description: "A journey through planets, galaxies, and the future of human space exploration.",
        thumbnail: "https://images.unsplash.com/photo-1446776877081-d282a0f896e2?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4",
        category: "Education",
        views: 312000,
        likes: 25100,
        creator: {
            id: "user58",
            name: "Cosmos Channel",
            avatar: "https://i.pravatar.cc/40?img=58"
        }
    },
    {
        id: "59",
        title: "Street Photography Secrets",
        description: "Learn how professional photographers capture amazing street moments.",
        thumbnail: "https://images.unsplash.com/photo-1452587925148-ce544e77e70d?w=400&h=225&fit=crop",
        videoUrl: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyrides.mp4",
        category: "Creative",
        views: 86000,
        likes: 6700,
        creator: {
            id: "user59",
            name: "Visual Stories",
            avatar: "https://i.pravatar.cc/40?img=59"
        }
    }

];


export default mockVideos;