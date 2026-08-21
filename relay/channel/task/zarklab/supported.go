package zarklab

// Zark Lab 有 165 个公开 preset，其中只有 67 个不要求上传输入文件。
// 这里只收录「纯提示词即可跑通」的那部分，且分成图片与视频两组，
// 方便管理员按能力挂到不同分组（zark-image / zark-video）。
//
// 需要上传参考图的 preset（如 painterly_* 系列 min=1、hero_shot_video min=2）
// 不在此列：它们要求调用方先提供图片 URL，走 images 字段才能提交。
// 适配器本身支持这类 preset，把模型名加进渠道即可，但纯文生图会被拒。

// ImagePresets 输出静态图片。
var ImagePresets = []string{
	"comic_style",
	"comic_character_style",
	"comic_location_style",
	"comic_cover",
	"comic_first_page",
	"comic_story_pages",
	"comic_final_page",
	"character_sheet_builder",
	"portrait_sheet_builder",
	"character_expression_sheet",
	"character_wardrobe_sheet",
	"character_pose_sheet",
	"environment_sheet_builder",
	"storyboard_image_builder",
	"neon_cyberpunk_character_sheet",
	"pixel_arcade_character_sheet",
	"shinobi_action_character_sheet",
	"mythic_warrior_character_sheet",
	"zombie_survival_character_sheet",
	"neon_cyberpunk_world_sheet",
	"mythic_fantasy_world_sheet",
	"gamer_thumbnail_boss_image",
	"gamer_versus_card_image",
	"gamer_live_tonight_poster_image",
}

// VideoPresets 输出视频。上游报价明显更高（UI 计价 1000+），
// 实际扣费以 credits_used 为准。
var VideoPresets = []string{
	"gamer_going_live_bumper_video",
	"gamer_rank_up_flex_video",
	"gamer_victory_pose_video",
	"vfx_transformation_video",
	"multi_shot_story_video",
}

// SupportedPresets 返回渠道对外暴露的全部 preset 名。
func SupportedPresets() []string {
	all := make([]string, 0, len(ImagePresets)+len(VideoPresets))
	all = append(all, ImagePresets...)
	all = append(all, VideoPresets...)
	return all
}
