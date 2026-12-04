// Build a compact, crisp DiffStudy_Demo.gif from the deterministic screenshots
// in src/web/guide/screenshots/ using only the Go standard library.
//
// Usage: go run scripts/demos/build-hero-gif.go
package main

import (
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"os"
	"path/filepath"
	"sort"
)

type slide struct {
	file    string
	delayCs int // centiseconds (100 = 1s)
}

var slides = []slide{
	{file: "01-workspace-overview.png", delayCs: 240},
	{file: "02-branch-compare.png", delayCs: 200},
	{file: "03-understand-and-ask.png", delayCs: 240},
	{file: "04-check-streaming.png", delayCs: 180},
	{file: "05-check-verdict.png", delayCs: 260},
	{file: "06-study-guide-viewer.png", delayCs: 220},
	{file: "07-visual-diagram-viewer.png", delayCs: 240},
	{file: "08-library-drawer.png", delayCs: 200},
	{file: "09-cli-tui.png", delayCs: 240},
}

const (
	targetW = 960
	targetH = 570
)

func loadPNG(path string) (image.Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return png.Decode(f)
}

// Bilinear downscale into an *image.RGBA of size (dstW, dstH).
func resizeBilinear(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))

	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)

	for y := 0; y < dstH; y++ {
		sy := (float64(y)+0.5)*scaleY - 0.5
		if sy < 0 {
			sy = 0
		}
		y0 := int(sy)
		y1 := y0 + 1
		if y1 >= srcH {
			y1 = srcH - 1
		}
		fy := sy - float64(y0)

		for x := 0; x < dstW; x++ {
			sx := (float64(x)+0.5)*scaleX - 0.5
			if sx < 0 {
				sx = 0
			}
			x0 := int(sx)
			x1 := x0 + 1
			if x1 >= srcW {
				x1 = srcW - 1
			}
			fx := sx - float64(x0)

			r00, g00, b00, _ := src.At(sb.Min.X+x0, sb.Min.Y+y0).RGBA()
			r10, g10, b10, _ := src.At(sb.Min.X+x1, sb.Min.Y+y0).RGBA()
			r01, g01, b01, _ := src.At(sb.Min.X+x0, sb.Min.Y+y1).RGBA()
			r11, g11, b11, _ := src.At(sb.Min.X+x1, sb.Min.Y+y1).RGBA()

			w00 := (1 - fx) * (1 - fy)
			w10 := fx * (1 - fy)
			w01 := (1 - fx) * fy
			w11 := fx * fy

			r := uint8((float64(r00>>8)*w00 + float64(r10>>8)*w10 + float64(r01>>8)*w01 + float64(r11>>8)*w11) + 0.5)
			g := uint8((float64(g00>>8)*w00 + float64(g10>>8)*w10 + float64(g01>>8)*w01 + float64(g11>>8)*w11) + 0.5)
			b := uint8((float64(b00>>8)*w00 + float64(b10>>8)*w10 + float64(b01>>8)*w01 + float64(b11>>8)*w11) + 0.5)

			off := dst.PixOffset(x, y)
			dst.Pix[off+0] = r
			dst.Pix[off+1] = g
			dst.Pix[off+2] = b
			dst.Pix[off+3] = 255
		}
	}
	return dst
}

type rgbBucket struct {
	r, g, b uint8
	count   int
}

type colorBox struct {
	items []rgbBucket
	total int
	minR, maxR uint8
	minG, maxG uint8
	minB, maxB uint8
}

func newBox(items []rgbBucket) colorBox {
	b := colorBox{
		items: items,
		minR:  255, minG: 255, minB: 255,
	}
	for _, it := range items {
		b.total += it.count
		if it.r < b.minR {
			b.minR = it.r
		}
		if it.r > b.maxR {
			b.maxR = it.r
		}
		if it.g < b.minG {
			b.minG = it.g
		}
		if it.g > b.maxG {
			b.maxG = it.g
		}
		if it.b < b.minB {
			b.minB = it.b
		}
		if it.b > b.maxB {
			b.maxB = it.b
		}
	}
	return b
}

func (b colorBox) span() int {
	dr := int(b.maxR) - int(b.minR)
	dg := int(b.maxG) - int(b.minG)
	db := int(b.maxB) - int(b.minB)
	m := dr
	if dg > m {
		m = dg
	}
	if db > m {
		m = db
	}
	return m
}

func (b colorBox) avgColor() color.RGBA {
	var sr, sg, sb int64
	for _, it := range b.items {
		c := int64(it.count)
		sr += int64(it.r) * c
		sg += int64(it.g) * c
		sb += int64(it.b) * c
	}
	t := int64(b.total)
	if t == 0 {
		return color.RGBA{0, 0, 0, 255}
	}
	return color.RGBA{
		R: uint8((sr + t/2) / t),
		G: uint8((sg + t/2) / t),
		B: uint8((sb + t/2) / t),
		A: 255,
	}
}

// Median-cut 256-color palette built from a 5-bit/channel RGB histogram.
func buildPalette(img *image.RGBA, maxColors int) color.Palette {
	const bins = 32 * 32 * 32
	hist := make([]int, bins)
	sumR := make([]int64, bins)
	sumG := make([]int64, bins)
	sumB := make([]int64, bins)

	pix := img.Pix
	for i := 0; i < len(pix); i += 4 {
		r, g, b := pix[i], pix[i+1], pix[i+2]
		idx := (int(r>>3) << 10) | (int(g>>3) << 5) | int(b>>3)
		hist[idx]++
		sumR[idx] += int64(r)
		sumG[idx] += int64(g)
		sumB[idx] += int64(b)
	}

	items := make([]rgbBucket, 0, 4096)
	for idx, c := range hist {
		if c == 0 {
			continue
		}
		items = append(items, rgbBucket{
			r:     uint8((sumR[idx] + int64(c)/2) / int64(c)),
			g:     uint8((sumG[idx] + int64(c)/2) / int64(c)),
			b:     uint8((sumB[idx] + int64(c)/2) / int64(c)),
			count: c,
		})
	}

	boxes := []colorBox{newBox(items)}
	for len(boxes) < maxColors {
		bestIdx := -1
		bestScore := -1
		for i, bx := range boxes {
			if len(bx.items) <= 1 {
				continue
			}
			// Balance color range and pixel population so UI text & accent inks stay crisp.
			score := bx.span() * (1 + bx.total/256)
			if score > bestScore {
				bestScore = score
				bestIdx = i
			}
		}
		if bestIdx < 0 || bestScore == 0 {
			break
		}

		bx := boxes[bestIdx]
		dr := int(bx.maxR) - int(bx.minR)
		dg := int(bx.maxG) - int(bx.minG)
		db := int(bx.maxB) - int(bx.minB)

		sort.Slice(bx.items, func(i, j int) bool {
			if dr >= dg && dr >= db {
				return bx.items[i].r < bx.items[j].r
			}
			if dg >= db {
				return bx.items[i].g < bx.items[j].g
			}
			return bx.items[i].b < bx.items[j].b
		})

		half := bx.total / 2
		acc := 0
		split := 1
		for i, it := range bx.items {
			acc += it.count
			if acc >= half && i > 0 {
				split = i
				break
			}
		}
		if split >= len(bx.items) {
			split = len(bx.items) - 1
		}

		left := newBox(bx.items[:split])
		right := newBox(bx.items[split:])
		boxes[bestIdx] = left
		boxes = append(boxes, right)
	}

	pal := make(color.Palette, 0, len(boxes))
	for _, bx := range boxes {
		pal = append(pal, bx.avgColor())
	}
	return pal
}

// Quantize using nearest-color lookup cached by 5-bit RGB key for crisp flat UI rendering.
func quantizeFrame(img *image.RGBA, pal color.Palette) *image.Paletted {
	b := img.Bounds()
	out := image.NewPaletted(b, pal)

	pr := make([]int, len(pal))
	pg := make([]int, len(pal))
	pb := make([]int, len(pal))
	for i, c := range pal {
		rgba := color.RGBAModel.Convert(c).(color.RGBA)
		pr[i], pg[i], pb[i] = int(rgba.R), int(rgba.G), int(rgba.B)
	}

	var cache [32768]int16
	for i := range cache {
		cache[i] = -1
	}

	srcPix := img.Pix
	dstPix := out.Pix
	w, h := b.Dx(), b.Dy()
	for y := 0; y < h; y++ {
		srcRow := y * img.Stride
		dstRow := y * out.Stride
		for x := 0; x < w; x++ {
			so := srcRow + x*4
			r, g, bl := int(srcPix[so]), int(srcPix[so+1]), int(srcPix[so+2])
			key := ((r >> 3) << 10) | ((g >> 3) << 5) | (bl >> 3)
			idx := cache[key]
			if idx < 0 {
				best := 0
				bestDist := 1 << 30
				for i := range pal {
					dr := r - pr[i]
					dg := g - pg[i]
					db := bl - pb[i]
					d := dr*dr*2 + dg*dg*4 + db*db
					if d < bestDist {
						bestDist = d
						best = i
					}
				}
				idx = int16(best)
				cache[key] = idx
			}
			dstPix[dstRow+x] = uint8(idx)
		}
	}
	return out
}

func main() {
	root, err := os.Getwd()
	if err != nil {
		panic(err)
	}
	shotsDir := filepath.Join(root, "src", "web", "guide", "screenshots")
	outPath := filepath.Join(root, "DiffStudy_Demo.gif")

	anim := &gif.GIF{
		LoopCount: 0,
		Config: image.Config{
			Width:  targetW,
			Height: targetH,
		},
	}

	for _, s := range slides {
		p := filepath.Join(shotsDir, s.file)
		img, err := loadPNG(p)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error loading %s: %v\n", p, err)
			os.Exit(1)
		}
		scaled := resizeBilinear(img, targetW, targetH)
		pal := buildPalette(scaled, 256)
		frame := quantizeFrame(scaled, pal)
		anim.Image = append(anim.Image, frame)
		anim.Delay = append(anim.Delay, s.delayCs)
		anim.Disposal = append(anim.Disposal, gif.DisposalNone)
	}
	anim.Config.ColorModel = anim.Image[0].Palette

	f, err := os.Create(outPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error creating %s: %v\n", outPath, err)
		os.Exit(1)
	}
	if err := gif.EncodeAll(f, anim); err != nil {
		f.Close()
		fmt.Fprintf(os.Stderr, "error encoding gif: %v\n", err)
		os.Exit(1)
	}
	if err := f.Close(); err != nil {
		fmt.Fprintf(os.Stderr, "error closing %s: %v\n", outPath, err)
		os.Exit(1)
	}

	info, _ := os.Stat(outPath)
	fmt.Printf("wrote %s (%d KB, %d frames, %dx%d)\n", outPath, info.Size()/1024, len(anim.Image), targetW, targetH)
}
